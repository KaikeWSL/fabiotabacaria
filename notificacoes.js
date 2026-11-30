// =====================================================================
//  NOTIFICAÇÕES E INSIGHTS
//  - Ficam no banco. Cada aviso tem uma "chave" única: depois de lido,
//    não aparece de novo.
//  - Avisos de situação (estoque, fiado atrasado, contas, comandas...) são
//    apagados sozinhos quando o problema se resolve; se voltar, avisa de novo.
//  - Avisos periódicos (resumo do dia, previsão do mês...) têm a data na chave.
// =====================================================================
import { LOCAL, calcularPeriodo } from './financeiro.js';

const n = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
const BRL = (v) => 'R$ ' + r2(v).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const HOJE = `(now() AT TIME ZONE 'America/Sao_Paulo')::date`;
const pad = (x) => String(x).padStart(2, '0');
const DIAS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const lista = (nomes, max = 3) => nomes.length <= max ? nomes.join(', ').replace(/, ([^,]*)$/, ' e $1')
    : `${nomes.slice(0, max).join(', ')} e mais ${nomes.length - max}`;

// Tipos que representam uma "situação": somem quando a situação acaba
const TIPOS_SITUACAO = ['estoque_zerado', 'estoque_acabando', 'compras', 'fiado_atraso', 'despesa',
    'comanda', 'prejuizo_mes', 'margem', 'sem_despesas'];

export async function ensureNotificacoesSchema(db) {
    const steps = [
        `CREATE TABLE IF NOT EXISTS notificacoes (
            id SERIAL PRIMARY KEY,
            chave VARCHAR(200) UNIQUE NOT NULL,
            tipo VARCHAR(40) NOT NULL,
            prioridade VARCHAR(10) NOT NULL DEFAULT 'media',
            icone VARCHAR(16),
            titulo VARCHAR(255) NOT NULL,
            mensagem TEXT,
            acao JSONB,
            dados JSONB,
            lida BOOLEAN NOT NULL DEFAULT FALSE,
            lida_em TIMESTAMP,
            criada_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE INDEX IF NOT EXISTS idx_notificacoes_lida ON notificacoes(lida)`
    ];
    for (const sql of steps) {
        try { await db.query(sql); } catch (e) { console.error('⚠️ Migração notificações:', e.message); }
    }
    console.log('✅ Estrutura de notificações verificada');
}

// ---------------------------------------------------------------------
// Dados de giro dos produtos (base da lista de compras)
// ---------------------------------------------------------------------
export async function giroProdutos(db) {
    const r = await db.query(`
        SELECT p.id, p.nome, p.quantidade_estoque AS estoque, p.estoque_minimo AS minimo,
               p.preco_custo AS custo, p.preco_venda AS venda,
               COALESCE(s.q30, 0) AS q30, COALESCE(s.q7, 0) AS q7,
               to_char(s.ultima, 'YYYY-MM-DD') AS ultima_venda,
               COALESCE(s.lucro30, 0) AS lucro30,
               substring(to_jsonb(p)->>'created_at' from 1 for 10) AS cadastrado
          FROM produtos p
          LEFT JOIN (
               SELECT iv.produto_id,
                      SUM(iv.quantidade) FILTER (WHERE ${LOCAL('v.data_venda')} >= ${HOJE} - 30) AS q30,
                      SUM(iv.quantidade) FILTER (WHERE ${LOCAL('v.data_venda')} >= ${HOJE} - 7) AS q7,
                      MAX(${LOCAL('v.data_venda')})::date AS ultima,
                      SUM(COALESCE(iv.subtotal, iv.quantidade * iv.preco_unitario) - iv.quantidade * COALESCE(iv.custo_unitario, 0))
                          FILTER (WHERE ${LOCAL('v.data_venda')} >= ${HOJE} - 30) AS lucro30
                 FROM itens_venda iv JOIN vendas v ON v.id = iv.venda_id
                GROUP BY iv.produto_id
          ) s ON s.produto_id = p.id
         ORDER BY p.nome`);
    return r.rows.map(p => {
        const estoque = parseInt(p.estoque) || 0, minimo = parseInt(p.minimo) || 0;
        const q30 = parseInt(p.q30) || 0, q7 = parseInt(p.q7) || 0;
        // Ritmo de venda: pesa mais a última semana
        const porDia = q30 > 0 || q7 > 0 ? Math.max(q30 / 30, (q7 / 7) * 0.6 + (q30 / 30) * 0.4) : 0;
        const diasRestantes = porDia > 0 ? estoque / porDia : null;
        // Sugestão: cobrir 14 dias de venda e manter o mínimo
        const alvo = Math.max(minimo * 2, Math.ceil(porDia * 14), minimo + 1);
        const sugerido = Math.max(0, alvo - estoque);
        const precisa = estoque <= 0 ? 'zerado'
            : estoque <= minimo ? 'baixo'
                : (diasRestantes !== null && diasRestantes <= 7 ? 'acabando' : null);
        return {
            id: p.id, nome: p.nome, estoque, minimo, custo: n(p.custo), venda: n(p.venda),
            q30, q7, por_dia: Math.round(porDia * 100) / 100,
            dias_restantes: diasRestantes === null ? null : Math.round(diasRestantes * 10) / 10,
            ultima_venda: p.ultima_venda, lucro30: r2(n(p.lucro30)), cadastrado: p.cadastrado || null,
            precisa, sugerido: precisa ? Math.max(sugerido, 1) : 0
        };
    });
}

export async function listaDeCompras(db) {
    const giro = await giroProdutos(db);
    const ordem = { zerado: 0, baixo: 1, acabando: 2 };
    const itens = giro.filter(p => p.precisa)
        .sort((a, b) => ordem[a.precisa] - ordem[b.precisa] || (b.por_dia - a.por_dia))
        .map(p => ({ ...p, custo_estimado: r2(p.sugerido * p.custo) }));
    return { itens, total_estimado: r2(itens.reduce((s, i) => s + i.custo_estimado, 0)) };
}

// ---------------------------------------------------------------------
// Gerador de notificações
// ---------------------------------------------------------------------
let ultimaGeracao = 0;
let gerando = null;

export async function gerarNotificacoes(db, { force = false } = {}) {
    if (!force && Date.now() - ultimaGeracao < 60 * 1000) return;
    if (gerando) return gerando;
    gerando = (async () => {
        try {
            await _gerar(db);
            ultimaGeracao = Date.now();
        } catch (e) {
            console.error('⚠️ Erro ao gerar notificações:', e.message);
        } finally {
            gerando = null;
        }
    })();
    return gerando;
}

async function _gerar(db) {
    const novas = [];      // notificações para inserir (se ainda não existirem)
    const situacoes = new Set(); // chaves de situação ainda ativas
    const add = (n) => { novas.push(n); if (TIPOS_SITUACAO.includes(n.tipo)) situacoes.add(n.chave); };

    const hojeR = await db.query(`SELECT to_char(${HOJE}, 'YYYY-MM-DD') AS hoje,
        EXTRACT(DOW FROM ${HOJE})::int AS dow, EXTRACT(DAY FROM ${HOJE})::int AS dia,
        EXTRACT(HOUR FROM (now() AT TIME ZONE 'America/Sao_Paulo'))::int AS hora,
        to_char(${HOJE} - 1, 'YYYY-MM-DD') AS ontem,
        to_char(date_trunc('week', ${HOJE}), 'YYYY-MM-DD') AS semana,
        to_char((date_trunc('month', ${HOJE}) + INTERVAL '1 month - 1 day')::date, 'DD')::int AS dias_mes`);
    const H = hojeR.rows[0];
    const mes = H.hoje.slice(0, 7);

    // ---------- 1. Estoque e lista de compras ----------
    const giro = await giroProdutos(db);
    const zerados = giro.filter(p => p.precisa === 'zerado' && (p.q30 > 0 || p.minimo > 0));
    for (const p of zerados) {
        add({
            chave: `estoque_zerado:${p.id}`, tipo: 'estoque_zerado', prioridade: 'alta', icone: '🚫',
            titulo: `Acabou: ${p.nome}`,
            mensagem: p.q30 > 0 ? `Sem estoque. Você vendeu ${p.q30} nos últimos 30 dias — está perdendo venda.` : 'Sem estoque.',
            acao: { tipo: 'compras' }
        });
    }
    const acabando = giro.filter(p => p.precisa === 'acabando' && p.dias_restantes !== null && p.dias_restantes <= 4);
    for (const p of acabando) {
        const d = Math.max(1, Math.round(p.dias_restantes));
        add({
            chave: `estoque_acabando:${p.id}`, tipo: 'estoque_acabando', prioridade: 'media', icone: '⏳',
            titulo: `${p.nome} acaba em ~${d} dia${d === 1 ? '' : 's'}`,
            mensagem: `Restam ${p.estoque}. Você vende cerca de ${String(p.por_dia).replace('.', ',')} por dia.`,
            acao: { tipo: 'compras' }
        });
    }
    const compras = giro.filter(p => p.precisa);
    if (compras.length) {
        const ids = compras.map(p => p.id).sort((a, b) => a - b).join('-');
        const custo = compras.reduce((s, p) => s + p.sugerido * p.custo, 0);
        add({
            chave: `compras:${ids}`, tipo: 'compras', prioridade: 'media', icone: '🛒',
            titulo: `Lista de compras: ${compras.length} produto${compras.length === 1 ? '' : 's'}`,
            mensagem: `${lista(compras.map(p => p.nome))}. Custo estimado da reposição: ${BRL(custo)}.`,
            acao: { tipo: 'compras' }
        });
    }

    // ---------- 2. Margem baixa / vendendo no prejuízo ----------
    for (const p of giro) {
        if (p.venda <= 0 || p.q30 === 0) continue;
        const margem = (p.venda - p.custo) / p.venda;
        if (p.venda <= p.custo) {
            add({
                chave: `margem:${p.id}:${p.venda}:${p.custo}`, tipo: 'margem', prioridade: 'alta', icone: '📉',
                titulo: `${p.nome} está sendo vendido no prejuízo`,
                mensagem: `Custa ${BRL(p.custo)} e é vendido por ${BRL(p.venda)}. Sugestão: vender por pelo menos ${BRL(Math.ceil(p.custo * 1.3 * 2) / 2)}.`,
                acao: { tipo: 'produto', id: p.id }
            });
        } else if (margem < 0.15 && p.q30 >= 5) {
            const sug = Math.ceil((p.custo / 0.7) * 2) / 2;
            add({
                chave: `margem:${p.id}:${p.venda}:${p.custo}`, tipo: 'margem', prioridade: 'baixa', icone: '💲',
                titulo: `Margem baixa: ${p.nome}`,
                mensagem: `Lucro de só ${BRL(p.venda - p.custo)} por unidade (${Math.round(margem * 100)}%). A ${BRL(sug)} você ganharia mais ${BRL((sug - p.venda) * p.q30)} por mês no mesmo ritmo.`,
                acao: { tipo: 'produto', id: p.id }
            });
        }
    }

    // ---------- 3. Estoque parado (mensal) ----------
    const diasDesde = (d) => d ? (new Date(H.hoje) - new Date(d)) / 86400000 : Infinity;
    const parados = giro.filter(p => p.estoque > 0 && p.custo > 0 &&
        diasDesde(p.ultima_venda) >= 45 && diasDesde(p.cadastrado) >= 45);
    const valorParado = parados.reduce((s, p) => s + p.estoque * p.custo, 0);
    if (parados.length && valorParado >= 30) {
        add({
            chave: `parados:${mes}`, tipo: 'parados', prioridade: 'baixa', icone: '📦',
            titulo: `${BRL(valorParado)} parados no estoque`,
            mensagem: `${parados.length} produto${parados.length === 1 ? '' : 's'} sem venda há 45 dias ou mais: ${lista(parados.sort((a, b) => b.estoque * b.custo - a.estoque * a.custo).map(p => p.nome))}. Que tal uma promoção?`,
            acao: { tab: 'produtos' }
        });
    }

    // ---------- 4. Fiado atrasado ----------
    const fiado = await db.query(`
        SELECT c.id, c.nome, SUM(v.total) AS devido,
               (${HOJE} - MIN(${LOCAL('v.data_venda')})::date) AS dias
          FROM vendas v JOIN clientes c ON c.id = v.cliente_id
         WHERE v.is_fiado = true AND v.pago = false AND v.total > 0
         GROUP BY c.id, c.nome`);
    for (const f of fiado.rows) {
        const dias = parseInt(f.dias) || 0;
        const faixa = dias >= 90 ? 90 : dias >= 60 ? 60 : dias >= 30 ? 30 : 0;
        if (!faixa) continue;
        add({
            chave: `fiado_atraso:${f.id}:${faixa}`, tipo: 'fiado_atraso', prioridade: faixa >= 60 ? 'alta' : 'media', icone: '📝',
            titulo: `${f.nome} deve ${BRL(n(f.devido))} há ${dias} dias`,
            mensagem: faixa >= 60 ? 'Fiado muito antigo. Vale cobrar ou combinar um pagamento parcial.' : 'O fiado mais antigo já passou de 30 dias.',
            acao: { tab: 'fiados' }
        });
    }

    // ---------- 5. Contas a pagar ----------
    const desp = await db.query(`
        SELECT id, descricao, valor, to_char(data, 'YYYY-MM-DD') AS data, (data - ${HOJE}) AS faltam
          FROM despesas WHERE excluida = false AND pago = false AND data <= ${HOJE} + 1`);
    for (const d of desp.rows) {
        const f = parseInt(d.faltam);
        const st = f < 0 ? 'vencida' : f === 0 ? 'hoje' : 'amanha';
        add({
            chave: `despesa:${d.id}:${st}`, tipo: 'despesa', prioridade: st === 'amanha' ? 'media' : 'alta', icone: '🧾',
            titulo: st === 'vencida' ? `Conta vencida: ${d.descricao}` : `${d.descricao} vence ${st === 'hoje' ? 'hoje' : 'amanhã'}`,
            mensagem: `${BRL(n(d.valor))}${st === 'vencida' ? ` · venceu em ${d.data.slice(8, 10)}/${d.data.slice(5, 7)}` : ''}. Quando pagar, marque como paga no painel.`,
            acao: { dash: 'despesas' }
        });
    }

    // ---------- 6. Comandas esquecidas ----------
    try {
        const cmd = await db.query(`
            SELECT c.id, COALESCE(cl.nome, c.nome, 'Cliente') AS nome,
                   COALESCE((SELECT SUM(quantidade * preco_unitario) FROM comanda_itens WHERE comanda_id = c.id), 0) AS total
              FROM comandas c LEFT JOIN clientes cl ON cl.id = c.cliente_id
             WHERE c.status = 'aberta' AND ${LOCAL('c.aberta_em')}::date < ${HOJE}`);
        for (const c of cmd.rows) {
            add({
                chave: `comanda:${c.id}`, tipo: 'comanda', prioridade: 'alta', icone: '🧾',
                titulo: `Comanda de ${c.nome} ficou aberta`,
                mensagem: `Aberta desde antes de hoje, com ${BRL(n(c.total))} para receber.`,
                acao: { tab: 'vendas' }
            });
        }
    } catch (e) { /* tabela de comandas ainda não existe */ }

    // ---------- 7. Resultado do mês e previsão ----------
    const inicioMes = `${mes}-01`;
    const mesAtual = (await calcularPeriodo(db, inicioMes, H.hoje, { detalhes: false })).resumo;
    if (H.dia >= 10 && mesAtual.resultado < 0) {
        add({
            chave: `prejuizo_mes:${mes}`, tipo: 'prejuizo_mes', prioridade: 'alta', icone: '🔻',
            titulo: `O mês está no prejuízo: − ${BRL(Math.abs(mesAtual.resultado))}`,
            mensagem: `Lucro das vendas ${BRL(mesAtual.lucro_bruto)} contra ${BRL(mesAtual.despesas_pagas + mesAtual.consumo)} de saídas. Veja onde dá para cortar no painel.`,
            acao: { dash: 'resumo' }
        });
    }
    if (H.dia >= 7 && H.dia <= H.dias_mes - 2) {
        const lucroDia = mesAtual.lucro_bruto / H.dia;
        const restantes = H.dias_mes - H.dia;
        const previsao = mesAtual.resultado + lucroDia * restantes - mesAtual.consumo / H.dia * restantes - mesAtual.despesas_pendentes;
        add({
            chave: `projecao:${mes}:${H.semana}`, tipo: 'projecao', prioridade: previsao < 0 ? 'media' : 'baixa',
            icone: previsao < 0 ? '📉' : '📈',
            titulo: previsao < 0 ? `Previsão: o mês pode fechar com prejuízo de ${BRL(Math.abs(previsao))}`
                : `Previsão: o mês deve fechar com lucro de ~${BRL(previsao)}`,
            mensagem: `Até agora: ${mesAtual.resultado < 0 ? '− ' : ''}${BRL(Math.abs(mesAtual.resultado))}. No ritmo atual você lucra ~${BRL(lucroDia)} por dia nas vendas${mesAtual.despesas_pendentes ? ` e ainda tem ${BRL(mesAtual.despesas_pendentes)} de contas a pagar` : ''}.`,
            acao: { dash: 'resumo' }
        });
    }
    // Lembrete de lançar contas
    if (H.dia >= 8) {
        const qd = await db.query(`SELECT
            (SELECT COUNT(*) FROM despesas WHERE excluida = false AND data >= $1::date) AS mes,
            (SELECT COUNT(*) FROM despesas_fixas WHERE ativo = true) AS fixas`, [inicioMes]);
        if (parseInt(qd.rows[0].mes) === 0 && parseInt(qd.rows[0].fixas) === 0) {
            add({
                chave: `sem_despesas:${mes}`, tipo: 'sem_despesas', prioridade: 'baixa', icone: '💡',
                titulo: 'Lance as contas do mês',
                mensagem: 'Nenhuma despesa lançada este mês. Sem água, luz e aluguel o lucro mostrado fica maior que o real.',
                acao: { despesa: true }
            });
        }
    }

    // ---------- 8. Resumo de ontem e recorde ----------
    const dias30 = await db.query(`
        SELECT ${LOCAL('data_venda')}::date AS dia, SUM(COALESCE(total_original, total)) AS vendido, COUNT(*) AS qtd
          FROM vendas
         WHERE ${LOCAL('data_venda')} >= ${HOJE} - 31
         GROUP BY 1`);
    const porDia = new Map(dias30.rows.map(d => [d.dia instanceof Date ? `${d.dia.getFullYear()}-${pad(d.dia.getMonth() + 1)}-${pad(d.dia.getDate())}` : String(d.dia).slice(0, 10), { vendido: n(d.vendido), qtd: parseInt(d.qtd) }]));
    const ontem = porDia.get(H.ontem);
    const outros = [...porDia.entries()].filter(([k]) => k !== H.ontem && k !== H.hoje).map(([, v]) => v.vendido);
    const media = outros.length ? outros.reduce((s, v) => s + v, 0) / outros.length : 0;
    if (ontem && ontem.qtd > 0) {
        const rOntem = (await calcularPeriodo(db, H.ontem, H.ontem, { detalhes: false })).resumo;
        const dif = media > 0 ? Math.round((ontem.vendido / media - 1) * 100) : null;
        add({
            chave: `resumo:${H.ontem}`, tipo: 'resumo', prioridade: dif !== null && dif >= 15 ? 'boa' : 'baixa', icone: '📊',
            titulo: `Ontem: vendeu ${BRL(ontem.vendido)} em ${ontem.qtd} venda${ontem.qtd === 1 ? '' : 's'}`,
            mensagem: `Resultado do dia: ${rOntem.resultado < 0 ? '− ' : ''}${BRL(Math.abs(rOntem.resultado))}.` +
                (dif !== null ? ` ${dif >= 0 ? `${dif}% acima` : `${Math.abs(dif)}% abaixo`} da média dos últimos 30 dias.` : ''),
            acao: { dash: 'ontem' }
        });
    }
    const hoje = porDia.get(H.hoje);
    const maxAnterior = Math.max(0, ...[...porDia.entries()].filter(([k]) => k !== H.hoje).map(([, v]) => v.vendido));
    if (hoje && porDia.size >= 10 && hoje.vendido > maxAnterior && maxAnterior > 0) {
        add({
            chave: `recorde:${H.hoje}`, tipo: 'recorde', prioridade: 'boa', icone: '🏆',
            titulo: `Recorde! ${BRL(hoje.vendido)} vendidos hoje`,
            mensagem: `É o melhor dia dos últimos 30 (o anterior foi ${BRL(maxAnterior)}).`,
            acao: { dash: 'hoje' }
        });
    }

    // ---------- 9. Campeão da semana passada (segunda em diante) ----------
    const top = await db.query(`
        SELECT COALESCE(p.nome, 'Produto') AS nome, SUM(iv.quantidade) AS qtd,
               SUM(COALESCE(iv.subtotal, iv.quantidade * iv.preco_unitario) - iv.quantidade * COALESCE(iv.custo_unitario, 0)) AS lucro
          FROM itens_venda iv JOIN vendas v ON v.id = iv.venda_id LEFT JOIN produtos p ON p.id = iv.produto_id
         WHERE ${LOCAL('v.data_venda')} >= date_trunc('week', ${HOJE}) - INTERVAL '7 days'
           AND ${LOCAL('v.data_venda')} < date_trunc('week', ${HOJE})
         GROUP BY 1 ORDER BY lucro DESC NULLS LAST LIMIT 3`);
    if (top.rows.length) {
        const t = top.rows[0];
        add({
            chave: `top_semana:${H.semana}`, tipo: 'top_semana', prioridade: 'boa', icone: '🥇',
            titulo: `Campeão da semana passada: ${t.nome}`,
            mensagem: `${parseInt(t.qtd)} vendidos, ${BRL(n(t.lucro))} de lucro.` +
                (top.rows.length > 1 ? ` Depois vieram ${lista(top.rows.slice(1).map(x => x.nome))}. Não deixe faltar!` : ' Não deixe faltar!'),
            acao: { dash: 'produtos' }
        });
    }

    // ---------- 10. Melhor dia e horário (mensal) ----------
    const pico = await db.query(`
        SELECT EXTRACT(DOW FROM ${LOCAL('data_venda')})::int AS dow, EXTRACT(HOUR FROM ${LOCAL('data_venda')})::int AS hora,
               COALESCE(total_original, total) AS valor
          FROM vendas WHERE ${LOCAL('data_venda')} >= ${HOJE} - 28`);
    if (pico.rows.length >= 40) {
        const porDow = Array(7).fill(0), porHora = Array(24).fill(0);
        pico.rows.forEach(x => { porDow[x.dow] += n(x.valor); porHora[x.hora] += n(x.valor); });
        const melhorDia = porDow.indexOf(Math.max(...porDow));
        const piorDia = porDow.indexOf(Math.min(...porDow.map((v, i) => v || Infinity)));
        let melhorH = 0, melhorV = -1;
        for (let h = 0; h < 23; h++) { const v = porHora[h] + porHora[h + 1]; if (v > melhorV) { melhorV = v; melhorH = h; } }
        add({
            chave: `pico:${mes}`, tipo: 'pico', prioridade: 'baixa', icone: '⏰',
            titulo: `Seu melhor dia é ${DIAS[melhorDia]}, das ${melhorH}h às ${melhorH + 2}h`,
            mensagem: `Nas últimas 4 semanas, ${DIAS[melhorDia]} foi o dia que mais vendeu e ${DIAS[piorDia]} o mais fraco. Garanta estoque cheio antes do pico.`,
            acao: { dash: 'mes' }
        });
    }

    // ---------- 11. Cliente frequente que sumiu ----------
    const sumiu = await db.query(`
        SELECT c.id, c.nome, COUNT(*) AS compras, MAX(${LOCAL('v.data_venda')})::date AS ultima,
               (${HOJE} - MAX(${LOCAL('v.data_venda')})::date) AS dias
          FROM vendas v JOIN clientes c ON c.id = v.cliente_id
         WHERE ${LOCAL('v.data_venda')} >= ${HOJE} - 75 AND LOWER(c.nome) NOT IN ('balcão', 'balcao')
         GROUP BY c.id, c.nome
        HAVING COUNT(*) >= 4 AND MAX(${LOCAL('v.data_venda')})::date <= ${HOJE} - 15`);
    for (const c of sumiu.rows.slice(0, 5)) {
        add({
            chave: `cliente_sumiu:${c.id}:${mes}`, tipo: 'cliente_sumiu', prioridade: 'baixa', icone: '👋',
            titulo: `${c.nome} não compra há ${parseInt(c.dias)} dias`,
            mensagem: `Era cliente frequente (${parseInt(c.compras)} compras nos últimos meses). Que tal mandar uma mensagem?`,
            acao: { tab: 'clientes' }
        });
    }

    // ---------- Gravar ----------
    for (const x of novas) {
        await db.query(`
            INSERT INTO notificacoes (chave, tipo, prioridade, icone, titulo, mensagem, acao, dados)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            ON CONFLICT (chave) DO UPDATE
               SET titulo = EXCLUDED.titulo, mensagem = EXCLUDED.mensagem, prioridade = EXCLUDED.prioridade
             WHERE notificacoes.lida = false`,
            [x.chave, x.tipo, x.prioridade, x.icone, x.titulo, x.mensagem, JSON.stringify(x.acao || null), JSON.stringify(x.dados || null)]);
    }
    // Situações que acabaram: apaga (lidas ou não) para poder avisar de novo no futuro
    await db.query(`DELETE FROM notificacoes WHERE tipo = ANY($1) AND NOT (chave = ANY($2))`,
        [TIPOS_SITUACAO, [...situacoes]]);
    // Limpeza: lidas com mais de 90 dias e periódicas antigas
    await db.query(`DELETE FROM notificacoes WHERE criada_em < now() - INTERVAL '90 days'`);
}

// ---------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------
export function registerNotificacoesRoutes(app, db) {
    const ORDEM = `CASE prioridade WHEN 'alta' THEN 0 WHEN 'media' THEN 1 WHEN 'boa' THEN 2 ELSE 3 END`;

    // Só as NÃO lidas (lida = some da lista)
    app.get('/api/notificacoes', async (req, res) => {
        try {
            await gerarNotificacoes(db, { force: req.query.atualizar === '1' });
            const r = await db.query(`
                SELECT id, chave, tipo, prioridade, icone, titulo, mensagem, acao,
                       to_char(${LOCAL('criada_em')}, 'YYYY-MM-DD"T"HH24:MI:SS') || '-03:00' AS criada_em
                  FROM notificacoes WHERE lida = false
                 ORDER BY ${ORDEM}, criada_em DESC LIMIT 100`);
            res.json({ total: r.rows.length, notificacoes: r.rows });
        } catch (e) {
            console.error('❌ Erro ao listar notificações:', e);
            res.status(500).json({ error: 'Erro ao carregar notificações' });
        }
    });

    app.post('/api/notificacoes/:id/lida', async (req, res) => {
        try {
            await db.query(`UPDATE notificacoes SET lida = true, lida_em = CURRENT_TIMESTAMP WHERE id = $1`, [req.params.id]);
            res.json({ success: true });
        } catch (e) { res.status(500).json({ error: 'Erro ao marcar como lida' }); }
    });

    app.post('/api/notificacoes/ler-todas', async (req, res) => {
        try {
            const r = await db.query(`UPDATE notificacoes SET lida = true, lida_em = CURRENT_TIMESTAMP WHERE lida = false`);
            res.json({ success: true, marcadas: r.rowCount });
        } catch (e) { res.status(500).json({ error: 'Erro ao marcar todas como lidas' }); }
    });

    // Lista de compras com sugestão de quantidade
    app.get('/api/insights/compras', async (req, res) => {
        try { res.json(await listaDeCompras(db)); }
        catch (e) { console.error(e); res.status(500).json({ error: 'Erro ao montar lista de compras' }); }
    });

    // Giro de todos os produtos (para a tela de insights)
    app.get('/api/insights/produtos', async (req, res) => {
        try { res.json(await giroProdutos(db)); }
        catch (e) { res.status(500).json({ error: 'Erro ao calcular giro' }); }
    });
}
