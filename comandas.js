// =====================================================================
//  COMANDAS – conta aberta do cliente durante o dia, paga no final
//  - Cada produto lançado já sai do estoque (saiu da prateleira)
//  - Ao fechar, vira uma venda normal com a forma de pagamento escolhida
//    (o lucro entra no dia do fechamento). Pode fechar como fiado.
//  - Cancelar a comanda devolve os produtos ao estoque
// =====================================================================
import { LOCAL } from './financeiro.js';

const n = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;

export async function ensureComandasSchema(db) {
    const steps = [
        `CREATE TABLE IF NOT EXISTS comandas (
            id SERIAL PRIMARY KEY,
            cliente_id INTEGER REFERENCES clientes(id),
            nome VARCHAR(255),
            status VARCHAR(20) NOT NULL DEFAULT 'aberta',
            observacao TEXT,
            aberta_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            fechada_em TIMESTAMP,
            venda_id INTEGER REFERENCES vendas(id) ON DELETE SET NULL
        )`,
        `CREATE TABLE IF NOT EXISTS comanda_itens (
            id SERIAL PRIMARY KEY,
            comanda_id INTEGER NOT NULL REFERENCES comandas(id) ON DELETE CASCADE,
            produto_id INTEGER REFERENCES produtos(id),
            produto_nome VARCHAR(255),
            quantidade INTEGER NOT NULL,
            preco_unitario DECIMAL(10,2) NOT NULL,
            custo_unitario DECIMAL(10,2) DEFAULT 0,
            adicionado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE INDEX IF NOT EXISTS idx_comandas_status ON comandas(status)`,
        `CREATE INDEX IF NOT EXISTS idx_comanda_itens_comanda ON comanda_itens(comanda_id)`
    ];
    for (const sql of steps) {
        try { await db.query(sql); } catch (e) { console.error('⚠️ Migração comandas:', e.message); }
    }
    console.log('✅ Estrutura de comandas verificada');
}

async function carregarComandas(q, where = `c.status = 'aberta'`, params = []) {
    const r = await q(`
        SELECT c.id, c.cliente_id, COALESCE(cl.nome, c.nome, 'Cliente') AS cliente_nome, c.status, c.observacao,
               to_char(${LOCAL('c.aberta_em')}, 'YYYY-MM-DD"T"HH24:MI:SS') AS aberta_em,
               to_char(${LOCAL('c.fechada_em')}, 'YYYY-MM-DD"T"HH24:MI:SS') AS fechada_em,
               c.venda_id,
               COALESCE(json_agg(json_build_object(
                    'id', ci.id, 'produto_id', ci.produto_id, 'produto_nome', ci.produto_nome,
                    'quantidade', ci.quantidade, 'preco_unitario', ci.preco_unitario,
                    'hora', to_char(${LOCAL('ci.adicionado_em')}, 'HH24:MI')
               ) ORDER BY ci.id) FILTER (WHERE ci.id IS NOT NULL), '[]') AS itens
          FROM comandas c
          LEFT JOIN clientes cl ON cl.id = c.cliente_id
          LEFT JOIN comanda_itens ci ON ci.comanda_id = c.id
         WHERE ${where}
         GROUP BY c.id, cl.nome
         ORDER BY c.aberta_em ASC`, params);
    return r.rows.map(c => {
        const itens = (c.itens || []).map(i => ({
            ...i, quantidade: parseInt(i.quantidade), preco_unitario: n(i.preco_unitario),
            subtotal: r2(parseInt(i.quantidade) * n(i.preco_unitario))
        }));
        return {
            ...c, itens,
            qtd_itens: itens.reduce((s, i) => s + i.quantidade, 0),
            total: r2(itens.reduce((s, i) => s + i.subtotal, 0))
        };
    });
}

export function registerComandasRoutes(app, db, cache) {
    const limpar = () => cache.clear();

    // Lista comandas abertas (ou ?status=fechada&data=AAAA-MM-DD)
    app.get('/api/comandas', async (req, res) => {
        try {
            const { status = 'aberta', data } = req.query;
            let lista;
            if (status === 'fechada' && /^\d{4}-\d{2}-\d{2}$/.test(data || '')) {
                lista = await carregarComandas((t, p) => db.query(t, p),
                    `c.status = 'fechada' AND ${LOCAL('c.fechada_em')}::date = $1::date`, [data]);
            } else {
                lista = await carregarComandas((t, p) => db.query(t, p));
            }
            res.json(lista);
        } catch (e) {
            console.error('❌ Erro ao listar comandas:', e);
            res.status(500).json({ error: 'Erro ao carregar comandas' });
        }
    });

    app.get('/api/comandas/:id', async (req, res) => {
        try {
            const [c] = await carregarComandas((t, p) => db.query(t, p), 'c.id = $1', [req.params.id]);
            if (!c) return res.status(404).json({ error: 'Comanda não encontrada' });
            res.json(c);
        } catch (e) {
            res.status(500).json({ error: 'Erro ao carregar comanda' });
        }
    });

    // Abrir comanda: { cliente_id } ou { nome } (cria o cliente se não existir)
    app.post('/api/comandas', async (req, res) => {
        try {
            let { cliente_id, nome, observacao } = req.body || {};
            nome = String(nome || '').trim();
            if (!cliente_id && !nome) return res.status(400).json({ error: 'Informe o cliente' });
            if (!cliente_id) {
                const ex = await db.query('SELECT id FROM clientes WHERE LOWER(TRIM(nome)) = LOWER($1) LIMIT 1', [nome]);
                if (ex.rows.length) cliente_id = ex.rows[0].id;
                else cliente_id = (await db.query('INSERT INTO clientes (nome) VALUES ($1) RETURNING id', [nome])).rows[0].id;
            }
            const aberta = await db.query(`SELECT id FROM comandas WHERE cliente_id = $1 AND status = 'aberta' LIMIT 1`, [cliente_id]);
            if (aberta.rows.length) {
                return res.json({ id: aberta.rows[0].id, ja_existia: true, message: 'Este cliente já tem uma comanda aberta' });
            }
            const r = await db.query(
                `INSERT INTO comandas (cliente_id, nome, observacao) VALUES ($1, $2, $3) RETURNING id`,
                [cliente_id, nome || null, observacao || null]);
            limpar();
            res.json({ id: r.rows[0].id, cliente_id, message: 'Comanda aberta' });
        } catch (e) {
            console.error('❌ Erro ao abrir comanda:', e);
            res.status(500).json({ error: 'Erro ao abrir comanda', details: e.message });
        }
    });

    // Lançar produtos: { itens: [{ produto_id, quantidade }] } – baixa o estoque na hora
    app.post('/api/comandas/:id/itens', async (req, res) => {
        const client = await db.getClient();
        try {
            const itens = Array.isArray(req.body?.itens) ? req.body.itens
                : (req.body?.produto_id ? [{ produto_id: req.body.produto_id, quantidade: req.body.quantidade || 1 }] : []);
            if (!itens.length) return res.status(400).json({ error: 'Nenhum produto informado' });
            await client.query('BEGIN');
            const c = await client.query(`SELECT id, status FROM comandas WHERE id = $1 FOR UPDATE`, [req.params.id]);
            if (!c.rows.length) throw Object.assign(new Error('Comanda não encontrada'), { status: 404 });
            if (c.rows[0].status !== 'aberta') throw Object.assign(new Error('Esta comanda já foi fechada'), { status: 400 });
            for (const it of itens) {
                const pid = parseInt(it.produto_id), qtd = parseInt(it.quantidade) || 1;
                if (!pid || qtd <= 0) throw Object.assign(new Error('Item inválido'), { status: 400 });
                const p = await client.query(
                    'SELECT nome, preco_venda, preco_custo, quantidade_estoque FROM produtos WHERE id = $1 FOR UPDATE', [pid]);
                if (!p.rows.length) throw Object.assign(new Error('Produto não encontrado'), { status: 404 });
                const prod = p.rows[0];
                if (prod.quantidade_estoque < qtd) {
                    throw Object.assign(new Error(`Estoque insuficiente para "${prod.nome}" (tem ${prod.quantidade_estoque})`), { status: 400 });
                }
                // Mesmo produto lançado de novo: soma na mesma linha
                const ex = await client.query(
                    `SELECT id FROM comanda_itens WHERE comanda_id = $1 AND produto_id = $2 AND preco_unitario = $3 LIMIT 1`,
                    [req.params.id, pid, prod.preco_venda]);
                if (ex.rows.length) {
                    await client.query(`UPDATE comanda_itens SET quantidade = quantidade + $1, adicionado_em = CURRENT_TIMESTAMP WHERE id = $2`, [qtd, ex.rows[0].id]);
                } else {
                    await client.query(`
                        INSERT INTO comanda_itens (comanda_id, produto_id, produto_nome, quantidade, preco_unitario, custo_unitario)
                        VALUES ($1, $2, $3, $4, $5, $6)`,
                        [req.params.id, pid, prod.nome, qtd, prod.preco_venda, prod.preco_custo || 0]);
                }
                await client.query('UPDATE produtos SET quantidade_estoque = quantidade_estoque - $1 WHERE id = $2', [qtd, pid]);
            }
            await client.query('COMMIT');
            limpar();
            const [comanda] = await carregarComandas((t, p) => db.query(t, p), 'c.id = $1', [req.params.id]);
            res.json(comanda);
        } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(e.status || 500).json({ error: e.message || 'Erro ao lançar produto' });
        } finally {
            client.release();
        }
    });

    // Alterar quantidade de um item (0 = remover). Ajusta o estoque pela diferença.
    app.put('/api/comandas/:id/itens/:itemId', async (req, res) => {
        const client = await db.getClient();
        try {
            const nova = Math.max(0, parseInt(req.body?.quantidade));
            if (!Number.isFinite(nova)) return res.status(400).json({ error: 'Quantidade inválida' });
            await client.query('BEGIN');
            const r = await client.query(`
                SELECT ci.id, ci.produto_id, ci.quantidade, c.status FROM comanda_itens ci
                  JOIN comandas c ON c.id = ci.comanda_id
                 WHERE ci.id = $1 AND ci.comanda_id = $2 FOR UPDATE OF ci`, [req.params.itemId, req.params.id]);
            if (!r.rows.length) throw Object.assign(new Error('Item não encontrado'), { status: 404 });
            const it = r.rows[0];
            if (it.status !== 'aberta') throw Object.assign(new Error('Esta comanda já foi fechada'), { status: 400 });
            const diff = nova - it.quantidade;
            if (diff > 0 && it.produto_id) {
                const p = await client.query('SELECT nome, quantidade_estoque FROM produtos WHERE id = $1 FOR UPDATE', [it.produto_id]);
                if (p.rows.length && p.rows[0].quantidade_estoque < diff) {
                    throw Object.assign(new Error(`Estoque insuficiente para "${p.rows[0].nome}"`), { status: 400 });
                }
            }
            if (it.produto_id && diff !== 0) {
                await client.query('UPDATE produtos SET quantidade_estoque = quantidade_estoque - $1 WHERE id = $2', [diff, it.produto_id]);
            }
            if (nova === 0) await client.query('DELETE FROM comanda_itens WHERE id = $1', [it.id]);
            else await client.query('UPDATE comanda_itens SET quantidade = $1 WHERE id = $2', [nova, it.id]);
            await client.query('COMMIT');
            limpar();
            const [comanda] = await carregarComandas((t, p) => db.query(t, p), 'c.id = $1', [req.params.id]);
            res.json(comanda);
        } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(e.status || 500).json({ error: e.message || 'Erro ao alterar item' });
        } finally {
            client.release();
        }
    });

    // Fechar conta: { forma_pagamento: dinheiro|pix|cartao|fiado, total?: valor cobrado }
    app.post('/api/comandas/:id/fechar', async (req, res) => {
        const client = await db.getClient();
        try {
            let forma = String(req.body?.forma_pagamento || 'dinheiro').toLowerCase();
            if (!['dinheiro', 'pix', 'cartao', 'fiado'].includes(forma)) forma = 'dinheiro';
            const fiado = forma === 'fiado';
            await client.query('BEGIN');
            const c = await client.query(`SELECT id, cliente_id, status FROM comandas WHERE id = $1 FOR UPDATE`, [req.params.id]);
            if (!c.rows.length) throw Object.assign(new Error('Comanda não encontrada'), { status: 404 });
            if (c.rows[0].status !== 'aberta') throw Object.assign(new Error('Esta comanda já foi fechada'), { status: 400 });
            const itens = (await client.query(`SELECT * FROM comanda_itens WHERE comanda_id = $1 ORDER BY id`, [req.params.id])).rows;
            if (!itens.length) throw Object.assign(new Error('A comanda está vazia'), { status: 400 });

            const soma = r2(itens.reduce((s, i) => s + i.quantidade * n(i.preco_unitario), 0));
            let total = parseFloat(req.body?.total);
            if (!Number.isFinite(total) || total < 0) total = soma;
            total = r2(total);

            const v = await client.query(`
                INSERT INTO vendas (cliente_id, total, total_original, is_fiado, pago, forma_pagamento, data_venda)
                VALUES ($1, $2, $2, $3, $4, $5, CURRENT_TIMESTAMP) RETURNING id`,
                [c.rows[0].cliente_id, total, fiado, !fiado, forma]);
            const vendaId = v.rows[0].id;
            for (const i of itens) {
                // Estoque já foi baixado quando o item entrou na comanda
                await client.query(`
                    INSERT INTO itens_venda (venda_id, produto_id, quantidade, preco_unitario, subtotal, custo_unitario)
                    VALUES ($1, $2, $3, $4, $5, $6)`,
                    [vendaId, i.produto_id, i.quantidade, i.preco_unitario, r2(i.quantidade * n(i.preco_unitario)), i.custo_unitario || 0]);
            }
            await client.query(`UPDATE comandas SET status = 'fechada', fechada_em = CURRENT_TIMESTAMP, venda_id = $1 WHERE id = $2`,
                [vendaId, req.params.id]);
            await client.query('COMMIT');
            limpar();
            const custo = itens.reduce((s, i) => s + i.quantidade * n(i.custo_unitario), 0);
            res.json({ success: true, venda_id: vendaId, total, forma_pagamento: forma, lucro: r2(total - custo) });
        } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            console.error('❌ Erro ao fechar comanda:', e.message);
            res.status(e.status || 500).json({ error: e.message || 'Erro ao fechar comanda' });
        } finally {
            client.release();
        }
    });

    // Cancelar comanda: devolve tudo ao estoque
    app.post('/api/comandas/:id/cancelar', async (req, res) => {
        const client = await db.getClient();
        try {
            await client.query('BEGIN');
            const c = await client.query(`SELECT status FROM comandas WHERE id = $1 FOR UPDATE`, [req.params.id]);
            if (!c.rows.length) throw Object.assign(new Error('Comanda não encontrada'), { status: 404 });
            if (c.rows[0].status !== 'aberta') throw Object.assign(new Error('Esta comanda já foi fechada'), { status: 400 });
            await client.query(`
                UPDATE produtos p SET quantidade_estoque = p.quantidade_estoque + x.qtd
                  FROM (SELECT produto_id, SUM(quantidade) AS qtd FROM comanda_itens
                         WHERE comanda_id = $1 AND produto_id IS NOT NULL GROUP BY produto_id) x
                 WHERE p.id = x.produto_id`, [req.params.id]);
            await client.query('DELETE FROM comanda_itens WHERE comanda_id = $1', [req.params.id]);
            await client.query(`UPDATE comandas SET status = 'cancelada', fechada_em = CURRENT_TIMESTAMP WHERE id = $1`, [req.params.id]);
            await client.query('COMMIT');
            limpar();
            res.json({ success: true });
        } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            res.status(e.status || 500).json({ error: e.message || 'Erro ao cancelar comanda' });
        } finally {
            client.release();
        }
    });
}

