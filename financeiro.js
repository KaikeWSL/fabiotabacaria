// =====================================================================
//  FINANCEIRO: despesas, despesas fixas, pagamentos de fiado e relatório
//  Regras de lucro:
//   - Venda à vista: lucro = valor da venda - custo dos produtos (no dia da venda)
//   - Venda fiado: o lucro entra SOMENTE quando o cliente paga, proporcional
//     ao valor pago (pagou metade = entra metade do lucro daquela venda)
//   - Meu consumo: desconta do lucro pelo preço de custo
//   - Despesas pagas: descontam do lucro no dia da despesa
//   - Despesas pendentes (fixas ainda não pagas): aparecem como "previsto"
// =====================================================================

// Converte um TIMESTAMP (sem fuso) gravado pelo banco para o horário de Brasília.
// Funciona tanto se o banco estiver em UTC quanto em America/Sao_Paulo.
export const LOCAL = (col) =>
    `((${col}) AT TIME ZONE current_setting('TimeZone') AT TIME ZONE 'America/Sao_Paulo')`;

const n = (v) => {
    const x = parseFloat(v);
    return Number.isFinite(x) ? x : 0;
};
const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const CATEGORIAS_DESPESA = [
    'aluguel', 'agua', 'luz', 'internet', 'telefone', 'funcionario',
    'impostos', 'manutencao', 'limpeza', 'transporte', 'embalagens', 'outros'
];

// ---------------------------------------------------------------------
// Estrutura do banco (idempotente – pode rodar quantas vezes quiser)
// ---------------------------------------------------------------------
export async function ensureFinanceSchema(db) {
    const steps = [
        // Custo gravado no momento da venda (para o lucro não mudar quando o custo do produto mudar)
        `ALTER TABLE itens_venda ADD COLUMN IF NOT EXISTS custo_unitario DECIMAL(10,2)`,
        `UPDATE itens_venda iv SET custo_unitario = COALESCE(p.preco_custo, 0)
           FROM produtos p WHERE iv.produto_id = p.id AND iv.custo_unitario IS NULL`,
        `UPDATE itens_venda SET custo_unitario = 0 WHERE custo_unitario IS NULL`,

        // Valor original da venda (o campo "total" continua sendo o saldo devedor no fiado)
        `ALTER TABLE vendas ADD COLUMN IF NOT EXISTS total_original DECIMAL(10,2)`,
        `UPDATE vendas SET total_original = total WHERE total_original IS NULL`,
        `ALTER TABLE vendas ADD COLUMN IF NOT EXISTS forma_pagamento VARCHAR(20)`,
        `UPDATE vendas SET forma_pagamento = CASE WHEN is_fiado THEN 'fiado' ELSE 'dinheiro' END
           WHERE forma_pagamento IS NULL`,
        `ALTER TABLE vendas ADD COLUMN IF NOT EXISTS data_pagamento TIMESTAMP`,

        // Pagamentos de fiado (compatível com a tabela criada pelo migrate-payments.js)
        `CREATE TABLE IF NOT EXISTS pagamentos_fiado (
            id SERIAL PRIMARY KEY,
            venda_id INTEGER REFERENCES vendas(id),
            cliente_id INTEGER REFERENCES clientes(id),
            valor_pagamento DECIMAL(10,2) NOT NULL,
            data_pagamento TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            observacao TEXT
        )`,
        `ALTER TABLE pagamentos_fiado ADD COLUMN IF NOT EXISTS forma_pagamento VARCHAR(20) DEFAULT 'dinheiro'`,
        `CREATE INDEX IF NOT EXISTS idx_pagamentos_fiado_venda ON pagamentos_fiado(venda_id)`,
        // Fiados que já estavam quitados antes desta versão viram um pagamento
        `INSERT INTO pagamentos_fiado (venda_id, cliente_id, valor_pagamento, data_pagamento, observacao)
           SELECT v.id, v.cliente_id, v.total, COALESCE(v.data_pagamento, v.data_venda), 'Migração automática'
             FROM vendas v
            WHERE v.is_fiado = true AND v.pago = true
              AND NOT EXISTS (SELECT 1 FROM pagamentos_fiado pf WHERE pf.venda_id = v.id)`,

        // Preço fiado deixa de existir: fiado usa o mesmo preço de venda
        `UPDATE produtos SET preco_fiado = preco_venda WHERE preco_fiado IS DISTINCT FROM preco_venda`,

        // Favoritos (garante que exista)
        `CREATE TABLE IF NOT EXISTS produtos_favoritos (
            id SERIAL PRIMARY KEY,
            produto_id INTEGER UNIQUE REFERENCES produtos(id) ON DELETE CASCADE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,

        // Sinuca (garante que exista)
        `CREATE TABLE IF NOT EXISTS sinuca_data (
            id INTEGER PRIMARY KEY DEFAULT 1,
            data JSONB NOT NULL DEFAULT '{}',
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT single_row CHECK (id = 1)
        )`,
        `INSERT INTO sinuca_data (id, data) VALUES (1, '{}') ON CONFLICT (id) DO NOTHING`,

        // Despesas
        `CREATE TABLE IF NOT EXISTS despesas_fixas (
            id SERIAL PRIMARY KEY,
            descricao VARCHAR(255) NOT NULL,
            categoria VARCHAR(50) DEFAULT 'outros',
            valor DECIMAL(10,2) NOT NULL,
            dia_vencimento INTEGER DEFAULT 5,
            ativo BOOLEAN DEFAULT TRUE,
            inicio DATE DEFAULT CURRENT_DATE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS despesas (
            id SERIAL PRIMARY KEY,
            descricao VARCHAR(255) NOT NULL,
            categoria VARCHAR(50) DEFAULT 'outros',
            valor DECIMAL(10,2) NOT NULL,
            data DATE NOT NULL DEFAULT CURRENT_DATE,
            pago BOOLEAN DEFAULT TRUE,
            observacao TEXT,
            fixa_id INTEGER REFERENCES despesas_fixas(id) ON DELETE SET NULL,
            competencia VARCHAR(7),
            excluida BOOLEAN DEFAULT FALSE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE UNIQUE INDEX IF NOT EXISTS despesas_fixa_competencia_uniq
            ON despesas(fixa_id, competencia) WHERE fixa_id IS NOT NULL`,
        `CREATE INDEX IF NOT EXISTS idx_despesas_data ON despesas(data)`
    ];

    for (const sql of steps) {
        try {
            await db.query(sql);
        } catch (error) {
            console.error('⚠️ Migração financeira falhou em:', sql.split('\n')[0].trim(), '-', error.message);
        }
    }
    console.log('✅ Estrutura financeira verificada');
}

// Cria as parcelas mensais das despesas fixas até o mês atual (ou até um mês pedido)
let ultimaGeracao = 0;
export async function gerarDespesasFixas(db, ateData = null, force = false) {
    if (!force && !ateData && Date.now() - ultimaGeracao < 60 * 1000) return;
    ultimaGeracao = Date.now();
    await db.query(`
        INSERT INTO despesas (descricao, categoria, valor, data, pago, fixa_id, competencia)
        SELECT f.descricao, f.categoria, f.valor,
               LEAST(m::date + (GREATEST(f.dia_vencimento, 1) - 1),
                     (m + INTERVAL '1 month' - INTERVAL '1 day')::date),
               false, f.id, to_char(m, 'YYYY-MM')
          FROM despesas_fixas f
          CROSS JOIN LATERAL generate_series(
                date_trunc('month', f.inicio::timestamp),
                date_trunc('month', GREATEST(
                    (now() AT TIME ZONE 'America/Sao_Paulo')::date,
                    COALESCE($1::date, (now() AT TIME ZONE 'America/Sao_Paulo')::date)
                )::timestamp),
                INTERVAL '1 month') AS m
         WHERE f.ativo = true
        ON CONFLICT (fixa_id, competencia) WHERE fixa_id IS NOT NULL DO NOTHING
    `, [ateData]);
}

// ---------------------------------------------------------------------
// Cálculo do resultado de um período
// ---------------------------------------------------------------------
function escolherAgrupamento(inicio, fim) {
    const dias = Math.round((new Date(fim) - new Date(inicio)) / 86400000) + 1;
    if (dias <= 1) return 'hora';
    if (dias <= 62) return 'dia';
    return 'mes';
}

function chave(dl, agrupar) {
    // dl = 'YYYY-MM-DD HH24' ou 'YYYY-MM-DD'
    if (agrupar === 'hora') return dl.slice(11, 13) || '00';
    if (agrupar === 'dia') return dl.slice(0, 10);
    return dl.slice(0, 7);
}

function gerarBaldes(inicio, fim, agrupar) {
    const out = [];
    if (agrupar === 'hora') {
        for (let h = 0; h < 24; h++) out.push(String(h).padStart(2, '0'));
    } else if (agrupar === 'dia') {
        const d = new Date(inicio + 'T12:00:00Z');
        const end = new Date(fim + 'T12:00:00Z');
        while (d <= end) {
            out.push(d.toISOString().slice(0, 10));
            d.setUTCDate(d.getUTCDate() + 1);
        }
    } else {
        let [y, m] = inicio.slice(0, 7).split('-').map(Number);
        const [ey, em] = fim.slice(0, 7).split('-').map(Number);
        while (y < ey || (y === ey && m <= em)) {
            out.push(`${y}-${String(m).padStart(2, '0')}`);
            m++;
            if (m > 12) { m = 1; y++; }
        }
    }
    return out;
}

function novoBalde(k) {
    return {
        chave: k, vendas_vista: 0, lucro_vista: 0, fiado_vendido: 0,
        fiado_recebido: 0, lucro_fiado: 0, consumo: 0, despesas: 0,
        despesas_pendentes: 0, num_vendas: 0, lucro_bruto: 0, resultado: 0, entradas: 0
    };
}

export async function calcularPeriodo(db, inicio, fim, { detalhes = true, agrupar = null } = {}) {
    agrupar = agrupar || escolherAgrupamento(inicio, fim);
    const params = [inicio, fim];

    const vendasQ = db.query(`
        SELECT v.id, v.is_fiado, v.pago, v.cliente_id, c.nome AS cliente_nome,
               COALESCE(v.forma_pagamento, CASE WHEN v.is_fiado THEN 'fiado' ELSE 'dinheiro' END) AS forma,
               COALESCE(v.total_original, v.total) AS total,
               v.total AS saldo,
               to_char(${LOCAL('v.data_venda')}, 'YYYY-MM-DD HH24:MI') AS dl,
               COALESCE((SELECT SUM(iv.quantidade * COALESCE(iv.custo_unitario, 0))
                           FROM itens_venda iv WHERE iv.venda_id = v.id), 0) AS custo
          FROM vendas v
          LEFT JOIN clientes c ON c.id = v.cliente_id
         WHERE ${LOCAL('v.data_venda')} >= $1::date
           AND ${LOCAL('v.data_venda')} < ($2::date + 1)
         ORDER BY v.data_venda`, params);

    const recebQ = db.query(`
        SELECT pf.id, pf.venda_id, pf.valor_pagamento AS valor, c.nome AS cliente_nome,
               COALESCE(pf.forma_pagamento, 'dinheiro') AS forma,
               to_char(${LOCAL('pf.data_pagamento')}, 'YYYY-MM-DD HH24:MI') AS dl,
               COALESCE(v.total_original, v.total) AS venda_total,
               COALESCE((SELECT SUM(iv.quantidade * COALESCE(iv.custo_unitario, 0))
                           FROM itens_venda iv WHERE iv.venda_id = v.id), 0) AS venda_custo
          FROM pagamentos_fiado pf
          JOIN vendas v ON v.id = pf.venda_id
          LEFT JOIN clientes c ON c.id = COALESCE(pf.cliente_id, v.cliente_id)
         WHERE ${LOCAL('pf.data_pagamento')} >= $1::date
           AND ${LOCAL('pf.data_pagamento')} < ($2::date + 1)
         ORDER BY pf.data_pagamento`, params);

    const consumoQ = db.query(`
        SELECT id, produto_nome, quantidade, total, observacao,
               to_char(${LOCAL('data_criacao')}, 'YYYY-MM-DD HH24:MI') AS dl
          FROM consumo
         WHERE ${LOCAL('data_criacao')} >= $1::date
           AND ${LOCAL('data_criacao')} < ($2::date + 1)
         ORDER BY data_criacao`, params);

    const despesasQ = db.query(`
        SELECT d.id, d.descricao, d.categoria, d.valor, d.pago, d.observacao, d.fixa_id,
               to_char(d.data, 'YYYY-MM-DD') AS data
          FROM despesas d
         WHERE d.excluida = false AND d.data >= $1::date AND d.data <= $2::date
         ORDER BY d.data DESC, d.id DESC`, params);

    const [vendasR, recebR, consumoR, despesasR] = await Promise.all([vendasQ, recebQ, consumoQ, despesasQ]);

    const baldes = new Map(gerarBaldes(inicio, fim, agrupar).map(k => [k, novoBalde(k)]));
    const balde = (dl) => {
        const k = chave(dl, agrupar);
        if (!baldes.has(k)) baldes.set(k, novoBalde(k));
        return baldes.get(k);
    };

    const resumo = {
        vendas_vista: 0, custo_vista: 0, lucro_vista: 0,
        fiado_vendido: 0, fiado_recebido: 0, lucro_fiado_recebido: 0,
        consumo: 0, despesas_pagas: 0, despesas_pendentes: 0,
        num_vendas: 0, num_vendas_vista: 0, num_vendas_fiado: 0,
        por_forma: { dinheiro: 0, pix: 0, cartao: 0, fiado: 0 },
        recebido_por_forma: { dinheiro: 0, pix: 0, cartao: 0 }
    };

    for (const v of vendasR.rows) {
        const total = n(v.total), custo = n(v.custo);
        const b = balde(v.dl);
        resumo.num_vendas++;
        b.num_vendas++;
        const forma = resumo.por_forma[v.forma] !== undefined ? v.forma : (v.is_fiado ? 'fiado' : 'dinheiro');
        resumo.por_forma[forma] += total;
        if (v.is_fiado) {
            resumo.fiado_vendido += total;
            resumo.num_vendas_fiado++;
            b.fiado_vendido += total;
        } else {
            resumo.vendas_vista += total;
            resumo.custo_vista += custo;
            resumo.lucro_vista += total - custo;
            resumo.num_vendas_vista++;
            b.vendas_vista += total;
            b.lucro_vista += total - custo;
        }
    }

    for (const p of recebR.rows) {
        const valor = n(p.valor), vt = n(p.venda_total), vc = n(p.venda_custo);
        const margem = vt > 0 ? (vt - vc) / vt : 0;
        const lucro = valor * margem;
        const b = balde(p.dl);
        resumo.fiado_recebido += valor;
        resumo.lucro_fiado_recebido += lucro;
        const f = resumo.recebido_por_forma[p.forma] !== undefined ? p.forma : 'dinheiro';
        resumo.recebido_por_forma[f] += valor;
        b.fiado_recebido += valor;
        b.lucro_fiado += lucro;
    }

    for (const c of consumoR.rows) {
        const t = n(c.total);
        resumo.consumo += t;
        balde(c.dl).consumo += t;
    }

    const porCategoria = {};
    for (const d of despesasR.rows) {
        const v = n(d.valor);
        const dl = agrupar === 'hora' ? `${d.data} 00` : d.data;
        const b = balde(dl);
        if (d.pago) {
            resumo.despesas_pagas += v;
            b.despesas += v;
            porCategoria[d.categoria || 'outros'] = (porCategoria[d.categoria || 'outros'] || 0) + v;
        } else {
            resumo.despesas_pendentes += v;
            b.despesas_pendentes += v;
        }
    }

    resumo.lucro_bruto = resumo.lucro_vista + resumo.lucro_fiado_recebido;
    resumo.resultado = resumo.lucro_bruto - resumo.consumo - resumo.despesas_pagas;
    resumo.resultado_previsto = resumo.resultado - resumo.despesas_pendentes;
    resumo.entradas = resumo.vendas_vista + resumo.fiado_recebido; // dinheiro que entrou
    resumo.vendido = resumo.vendas_vista + resumo.fiado_vendido;   // tudo que foi vendido
    resumo.ticket_medio = resumo.num_vendas ? resumo.vendido / resumo.num_vendas : 0;
    const receitaReconhecida = resumo.vendas_vista + resumo.fiado_recebido;
    resumo.margem = receitaReconhecida > 0 ? (resumo.lucro_bruto / receitaReconhecida) * 100 : 0;
    resumo.situacao = resumo.resultado > 0.004 ? 'lucro' : (resumo.resultado < -0.004 ? 'prejuizo' : 'zero');

    // Arredondar
    for (const k of Object.keys(resumo)) if (typeof resumo[k] === 'number') resumo[k] = r2(resumo[k]);
    for (const k of Object.keys(resumo.por_forma)) resumo.por_forma[k] = r2(resumo.por_forma[k]);
    for (const k of Object.keys(resumo.recebido_por_forma)) resumo.recebido_por_forma[k] = r2(resumo.recebido_por_forma[k]);

    const serie = [...baldes.values()]
        .sort((a, b) => a.chave.localeCompare(b.chave))
        .map(b => {
            b.lucro_bruto = b.lucro_vista + b.lucro_fiado;
            b.resultado = b.lucro_bruto - b.consumo - b.despesas;
            b.entradas = b.vendas_vista + b.fiado_recebido;
            for (const k of Object.keys(b)) if (typeof b[k] === 'number') b[k] = r2(b[k]);
            return b;
        });

    if (!detalhes) return { resumo, agrupar };

    const topQ = await db.query(`
        SELECT COALESCE(p.nome, 'Produto removido') AS nome,
               SUM(iv.quantidade) AS quantidade,
               SUM(COALESCE(iv.subtotal, iv.quantidade * iv.preco_unitario)) AS receita,
               SUM(COALESCE(iv.subtotal, iv.quantidade * iv.preco_unitario)
                   - iv.quantidade * COALESCE(iv.custo_unitario, 0)) AS lucro
          FROM itens_venda iv
          JOIN vendas v ON v.id = iv.venda_id
          LEFT JOIN produtos p ON p.id = iv.produto_id
         WHERE ${LOCAL('v.data_venda')} >= $1::date
           AND ${LOCAL('v.data_venda')} < ($2::date + 1)
         GROUP BY COALESCE(p.nome, 'Produto removido')
         ORDER BY lucro DESC NULLS LAST
         LIMIT 15`, params);

    return {
        resumo,
        agrupar,
        serie,
        top_produtos: topQ.rows.map(t => ({
            nome: t.nome, quantidade: parseInt(t.quantidade) || 0,
            receita: r2(n(t.receita)), lucro: r2(n(t.lucro))
        })),
        despesas_categorias: Object.entries(porCategoria)
            .map(([categoria, total]) => ({ categoria, total: r2(total) }))
            .sort((a, b) => b.total - a.total),
        despesas: despesasR.rows.map(d => ({ ...d, valor: n(d.valor) })),
        vendas: vendasR.rows.map(v => ({
            id: v.id, data: v.dl, cliente_nome: v.cliente_nome, forma: v.forma,
            is_fiado: v.is_fiado, pago: v.pago, total: n(v.total), saldo: n(v.saldo),
            custo: r2(n(v.custo)), lucro: r2(n(v.total) - n(v.custo))
        })),
        recebimentos: recebR.rows.map(p => ({
            id: p.id, venda_id: p.venda_id, data: p.dl, cliente_nome: p.cliente_nome,
            forma: p.forma, valor: n(p.valor),
            lucro: r2(n(p.valor) * (n(p.venda_total) > 0 ? (n(p.venda_total) - n(p.venda_custo)) / n(p.venda_total) : 0))
        })),
        consumos: consumoR.rows.map(c => ({ ...c, total: n(c.total) }))
    };
}

// ---------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------
export function registerFinanceRoutes(app, db, cache) {
    const limparCache = () => cache.clear();

    // ----- Relatório completo de um período -----
    app.get('/api/relatorio', async (req, res) => {
        try {
            const { inicio, fim, comparar_inicio, comparar_fim, agrupar } = req.query;
            if (!DATE_RE.test(inicio || '') || !DATE_RE.test(fim || '')) {
                return res.status(400).json({ error: 'Informe inicio e fim no formato AAAA-MM-DD' });
            }
            if (inicio > fim) return res.status(400).json({ error: 'Data inicial maior que a final' });

            await gerarDespesasFixas(db).catch(e => console.error('Despesas fixas:', e.message));

            const atual = await calcularPeriodo(db, inicio, fim, {
                agrupar: ['hora', 'dia', 'mes'].includes(agrupar) ? agrupar : null
            });

            let comparativo = null;
            if (DATE_RE.test(comparar_inicio || '') && DATE_RE.test(comparar_fim || '')) {
                comparativo = (await calcularPeriodo(db, comparar_inicio, comparar_fim, { detalhes: false })).resumo;
            }

            const geral = await db.query(`
                SELECT
                  (SELECT COALESCE(SUM(total), 0) FROM vendas WHERE is_fiado = true AND pago = false) AS fiado_aberto,
                  (SELECT COUNT(DISTINCT cliente_id) FROM vendas WHERE is_fiado = true AND pago = false) AS clientes_devendo,
                  (SELECT COUNT(*) FROM produtos WHERE quantidade_estoque <= estoque_minimo) AS estoque_baixo,
                  (SELECT COALESCE(SUM(quantidade_estoque * preco_custo), 0) FROM produtos WHERE quantidade_estoque > 0) AS valor_estoque,
                  (SELECT COUNT(*) FROM despesas WHERE excluida = false AND pago = false
                      AND data < (now() AT TIME ZONE 'America/Sao_Paulo')::date) AS despesas_vencidas
            `);
            const g = geral.rows[0];
            let comandas = { abertas: 0, total: 0, antigas: 0 };
            try {
                const cr = await db.query(`
                    SELECT COUNT(DISTINCT c.id) AS abertas,
                           COALESCE(SUM(ci.quantidade * ci.preco_unitario), 0) AS total,
                           COUNT(DISTINCT c.id) FILTER (WHERE ${LOCAL('c.aberta_em')}::date < (now() AT TIME ZONE 'America/Sao_Paulo')::date) AS antigas
                      FROM comandas c LEFT JOIN comanda_itens ci ON ci.comanda_id = c.id
                     WHERE c.status = 'aberta'`);
                comandas = { abertas: parseInt(cr.rows[0].abertas) || 0, total: r2(n(cr.rows[0].total)), antigas: parseInt(cr.rows[0].antigas) || 0 };
            } catch (e) { /* tabela ainda não existe */ }

            res.json({
                periodo: { inicio, fim },
                ...atual,
                comparativo,
                geral: {
                    fiado_aberto: r2(n(g.fiado_aberto)),
                    clientes_devendo: parseInt(g.clientes_devendo) || 0,
                    estoque_baixo: parseInt(g.estoque_baixo) || 0,
                    valor_estoque: r2(n(g.valor_estoque)),
                    despesas_vencidas: parseInt(g.despesas_vencidas) || 0,
                    comandas
                }
            });
        } catch (error) {
            console.error('❌ Erro no relatório:', error);
            res.status(500).json({ error: 'Erro ao gerar relatório', details: error.message });
        }
    });

    // ----- Despesas -----
    app.get('/api/despesas', async (req, res) => {
        try {
            const { inicio, fim } = req.query;
            await gerarDespesasFixas(db).catch(() => {});
            const params = [];
            let where = 'd.excluida = false';
            if (DATE_RE.test(inicio || '')) { params.push(inicio); where += ` AND d.data >= $${params.length}::date`; }
            if (DATE_RE.test(fim || '')) { params.push(fim); where += ` AND d.data <= $${params.length}::date`; }
            const result = await db.query(`
                SELECT d.id, d.descricao, d.categoria, d.valor, d.pago, d.observacao, d.fixa_id,
                       d.competencia, to_char(d.data, 'YYYY-MM-DD') AS data
                  FROM despesas d WHERE ${where}
                 ORDER BY d.data DESC, d.id DESC LIMIT 1000`, params);
            res.json(result.rows.map(d => ({ ...d, valor: n(d.valor) })));
        } catch (error) {
            console.error('❌ Erro ao listar despesas:', error);
            res.status(500).json({ error: 'Erro ao carregar despesas' });
        }
    });

    app.post('/api/despesas', async (req, res) => {
        const client = await db.getClient();
        try {
            const { descricao, categoria, valor, data, pago = true, observacao = null, fixa = false } = req.body || {};
            const v = n(valor);
            if (!descricao || !String(descricao).trim()) return res.status(400).json({ error: 'Informe a descrição' });
            if (!(v > 0)) return res.status(400).json({ error: 'Informe um valor maior que zero' });
            const dataOk = DATE_RE.test(data || '') ? data : null;
            const cat = CATEGORIAS_DESPESA.includes(categoria) ? categoria : 'outros';

            await client.query('BEGIN');
            let fixaId = null;
            if (fixa) {
                const f = await client.query(`
                    INSERT INTO despesas_fixas (descricao, categoria, valor, dia_vencimento, inicio)
                    VALUES ($1, $2, $3,
                            EXTRACT(DAY FROM COALESCE($4::date, (now() AT TIME ZONE 'America/Sao_Paulo')::date))::int,
                            COALESCE($4::date, (now() AT TIME ZONE 'America/Sao_Paulo')::date))
                    RETURNING id`, [String(descricao).trim(), cat, v, dataOk]);
                fixaId = f.rows[0].id;
            }
            const ins = await client.query(`
                INSERT INTO despesas (descricao, categoria, valor, data, pago, observacao, fixa_id, competencia)
                VALUES ($1, $2, $3, COALESCE($4::date, (now() AT TIME ZONE 'America/Sao_Paulo')::date), $5, $6, $7,
                        CASE WHEN $7::int IS NULL THEN NULL
                             ELSE to_char(COALESCE($4::date, (now() AT TIME ZONE 'America/Sao_Paulo')::date), 'YYYY-MM') END)
                RETURNING id`, [String(descricao).trim(), cat, v, dataOk, !!pago, observacao, fixaId]);
            await client.query('COMMIT');
            if (fixaId) await gerarDespesasFixas(db, null, true).catch(() => {});
            limparCache();
            res.json({ success: true, id: ins.rows[0].id, fixa_id: fixaId });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            console.error('❌ Erro ao criar despesa:', error);
            res.status(500).json({ error: 'Erro ao salvar despesa', details: error.message });
        } finally {
            client.release();
        }
    });

    app.put('/api/despesas/:id', async (req, res) => {
        try {
            const { descricao, categoria, valor, data, pago, observacao } = req.body || {};
            const v = n(valor);
            if (!descricao || !(v > 0) || !DATE_RE.test(data || '')) {
                return res.status(400).json({ error: 'Dados inválidos' });
            }
            const cat = CATEGORIAS_DESPESA.includes(categoria) ? categoria : 'outros';
            const r = await db.query(`
                UPDATE despesas SET descricao = $1, categoria = $2, valor = $3, data = $4::date,
                       pago = $5, observacao = $6
                 WHERE id = $7 AND excluida = false`,
                [String(descricao).trim(), cat, v, data, !!pago, observacao || null, req.params.id]);
            if (!r.rowCount) return res.status(404).json({ error: 'Despesa não encontrada' });
            limparCache();
            res.json({ success: true });
        } catch (error) {
            console.error('❌ Erro ao atualizar despesa:', error);
            res.status(500).json({ error: 'Erro ao atualizar despesa' });
        }
    });

    app.patch('/api/despesas/:id/pago', async (req, res) => {
        try {
            const pago = req.body?.pago !== false;
            const r = await db.query(`UPDATE despesas SET pago = $1 WHERE id = $2 AND excluida = false`, [pago, req.params.id]);
            if (!r.rowCount) return res.status(404).json({ error: 'Despesa não encontrada' });
            limparCache();
            res.json({ success: true, pago });
        } catch (error) {
            res.status(500).json({ error: 'Erro ao atualizar despesa' });
        }
    });

    app.delete('/api/despesas/:id', async (req, res) => {
        try {
            const d = await db.query('SELECT id, fixa_id FROM despesas WHERE id = $1', [req.params.id]);
            if (!d.rows.length) return res.status(404).json({ error: 'Despesa não encontrada' });
            if (d.rows[0].fixa_id) {
                // Parcela de despesa fixa: marca como excluída para não ser recriada
                await db.query('UPDATE despesas SET excluida = true WHERE id = $1', [req.params.id]);
            } else {
                await db.query('DELETE FROM despesas WHERE id = $1', [req.params.id]);
            }
            limparCache();
            res.json({ success: true });
        } catch (error) {
            console.error('❌ Erro ao excluir despesa:', error);
            res.status(500).json({ error: 'Erro ao excluir despesa' });
        }
    });

    // ----- Despesas fixas (repetem todo mês) -----
    app.get('/api/despesas-fixas', async (req, res) => {
        try {
            const r = await db.query(`
                SELECT id, descricao, categoria, valor, dia_vencimento, ativo, to_char(inicio, 'YYYY-MM-DD') AS inicio
                  FROM despesas_fixas ORDER BY ativo DESC, descricao`);
            res.json(r.rows.map(f => ({ ...f, valor: n(f.valor) })));
        } catch (error) {
            res.status(500).json({ error: 'Erro ao carregar despesas fixas' });
        }
    });

    app.put('/api/despesas-fixas/:id', async (req, res) => {
        try {
            const { descricao, categoria, valor, dia_vencimento, ativo = true } = req.body || {};
            const v = n(valor);
            const dia = Math.min(31, Math.max(1, parseInt(dia_vencimento) || 1));
            if (!descricao || !(v > 0)) return res.status(400).json({ error: 'Dados inválidos' });
            const cat = CATEGORIAS_DESPESA.includes(categoria) ? categoria : 'outros';
            const r = await db.query(`
                UPDATE despesas_fixas SET descricao = $1, categoria = $2, valor = $3, dia_vencimento = $4, ativo = $5
                 WHERE id = $6`, [String(descricao).trim(), cat, v, dia, !!ativo, req.params.id]);
            if (!r.rowCount) return res.status(404).json({ error: 'Despesa fixa não encontrada' });
            // Atualiza a parcela do mês atual se ainda não foi paga
            await db.query(`
                UPDATE despesas SET descricao = $1, categoria = $2, valor = $3
                 WHERE fixa_id = $4 AND pago = false AND excluida = false
                   AND competencia >= to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM')`,
                [String(descricao).trim(), cat, v, req.params.id]);
            limparCache();
            res.json({ success: true });
        } catch (error) {
            res.status(500).json({ error: 'Erro ao atualizar despesa fixa' });
        }
    });

    app.delete('/api/despesas-fixas/:id', async (req, res) => {
        try {
            // Para de repetir; o histórico já lançado continua
            await db.query('UPDATE despesas_fixas SET ativo = false WHERE id = $1', [req.params.id]);
            // Remove parcelas futuras ainda não pagas
            await db.query(`
                UPDATE despesas SET excluida = true
                 WHERE fixa_id = $1 AND pago = false
                   AND competencia > to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM')`,
                [req.params.id]);
            limparCache();
            res.json({ success: true });
        } catch (error) {
            res.status(500).json({ error: 'Erro ao remover despesa fixa' });
        }
    });

    // ----- Cancelar uma venda (qualquer tipo), com opção de devolver ao estoque -----
    app.post('/api/vendas/:id/cancelar', async (req, res) => {
        const client = await db.getClient();
        try {
            const devolverEstoque = req.body?.devolver_estoque !== false;
            await client.query('BEGIN');
            const v = await client.query('SELECT id FROM vendas WHERE id = $1 FOR UPDATE', [req.params.id]);
            if (!v.rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Venda não encontrada' });
            }
            if (devolverEstoque) {
                await client.query(`
                    UPDATE produtos p SET quantidade_estoque = p.quantidade_estoque + x.qtd
                      FROM (SELECT produto_id, SUM(quantidade) AS qtd FROM itens_venda
                             WHERE venda_id = $1 GROUP BY produto_id) x
                     WHERE p.id = x.produto_id`, [req.params.id]);
            }
            await client.query('DELETE FROM pagamentos_fiado WHERE venda_id = $1', [req.params.id]);
            await client.query('DELETE FROM itens_venda WHERE venda_id = $1', [req.params.id]);
            await client.query('DELETE FROM vendas WHERE id = $1', [req.params.id]);
            await client.query('COMMIT');
            limparCache();
            res.json({ success: true, message: 'Venda cancelada' });
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            console.error('❌ Erro ao cancelar venda:', error);
            res.status(500).json({ error: 'Erro ao cancelar venda', details: error.message });
        } finally {
            client.release();
        }
    });
}
