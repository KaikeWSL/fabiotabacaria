import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import Database from './database.js';
import { ensureFinanceSchema, registerFinanceRoutes, LOCAL } from './financeiro.js';
import { ensureComandasSchema, registerComandasRoutes } from './comandas.js';
import { ensureNotificacoesSchema, registerNotificacoesRoutes } from './notificacoes.js';

// Configurar timezone do Node.js para Brasília
process.env.TZ = 'America/Sao_Paulo';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 8000;

// Database instance
const db = new Database();

// Middleware otimizado
app.use(cors({
    origin: process.env.NODE_ENV === 'production' 
        ? ['https://tabacariafabio.netlify.app', 'https://sistema-vendas-api.onrender.com']
        : true,
    credentials: true
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, '../frontend'), {
    maxAge: process.env.NODE_ENV === 'production' ? '1d' : 0
}));

// Cache simples em memória para queries frequentes
const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutos

function getCached(key) {
    const item = cache.get(key);
    if (item && Date.now() - item.timestamp < CACHE_TTL) {
        return item.data;
    }
    cache.delete(key);
    return null;
}

function setCache(key, data) {
    cache.set(key, { data, timestamp: Date.now() });
}

// Função para verificar e criar tabelas necessárias
async function ensureTablesExist() {
    try {
        console.log('🔧 Verificando tabelas necessárias...');
        
        // Verificar se tabela consumo existe
        const checkConsumoTable = `
            SELECT EXISTS (
                SELECT FROM information_schema.tables 
                WHERE table_name = 'consumo'
            );
        `;
        
        const result = await db.query(checkConsumoTable);
        const tableExists = result.rows[0].exists;
        
        if (!tableExists) {
            console.log('📋 Criando tabela consumo...');
            
            const createConsumoTable = `
                CREATE TABLE consumo (
                    id SERIAL PRIMARY KEY,
                    produto_id INTEGER REFERENCES produtos(id),
                    produto_nome VARCHAR(255) NOT NULL,
                    quantidade INTEGER NOT NULL,
                    preco_unitario DECIMAL(10,2) NOT NULL,
                    total DECIMAL(10,2) NOT NULL,
                    observacao TEXT,
                    data_criacao TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
            `;
            
            await db.query(createConsumoTable);
            console.log('✅ Tabela consumo criada com sucesso!');
        } else {
            console.log('✅ Tabela consumo já existe');
        }
        
    } catch (error) {
        console.error('❌ Erro ao verificar/criar tabelas:', error);
        // Não parar o servidor, apenas logar o erro
    }
}

// Conectar ao banco na inicialização com retry
async function initializeDatabase() {
    let retries = 3;
    while (retries > 0) {
        try {
            await db.connect();
            console.log('✅ Banco conectado com sucesso');
            await ensureFinanceSchema(db);
            await ensureComandasSchema(db);
            await ensureNotificacoesSchema(db);
            return;
        } catch (error) {
            retries--;
            console.log(`❌ Erro na conexão. Tentativas restantes: ${retries}`);
            if (retries === 0) throw error;
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
    }
}

// Inicializar banco de forma assíncrona
initializeDatabase().catch(error => {
    console.error('❌ Falha crítica na conexão:', error);
    process.exit(1);
});

// Routes otimizadas

// Authentication (sem mudanças, pois é simples)
app.post('/api/auth', async (req, res) => {
    try {
        const { senha } = req.body;
        
        if (senha === 'fabio151443') {
            res.json({
                success: true,
                message: 'Login realizado com sucesso'
            });
        } else {
            res.status(401).json({
                success: false,
                message: 'Senha incorreta'
            });
        }
    } catch (error) {
        console.error('Erro na autenticação:', error);
        res.status(500).json({ error: 'Erro interno do servidor' });
    }
});

// Dashboard otimizado com uma única query
app.get('/api/dashboard', async (req, res) => {
    try {
        const cacheKey = 'dashboard';
        const cached = getCached(cacheKey);
        if (cached) {
            return res.json(cached);
        }

        // Query única otimizada para buscar todos os dados do dashboard
        const dashboardQuery = `
            WITH vendas_stats AS (
                SELECT 
                    -- Vendas hoje
                    SUM(CASE WHEN DATE(data_venda) = CURRENT_DATE THEN total ELSE 0 END) as vendas_hoje,
                    -- Vendas do mês
                    SUM(CASE WHEN EXTRACT(MONTH FROM data_venda) = EXTRACT(MONTH FROM CURRENT_DATE)
                             AND EXTRACT(YEAR FROM data_venda) = EXTRACT(YEAR FROM CURRENT_DATE) 
                             THEN total ELSE 0 END) as vendas_mes,
                    -- Vendas mês passado
                    SUM(CASE WHEN EXTRACT(MONTH FROM data_venda) = EXTRACT(MONTH FROM CURRENT_DATE - INTERVAL '1 month')
                             AND EXTRACT(YEAR FROM data_venda) = EXTRACT(YEAR FROM CURRENT_DATE - INTERVAL '1 month') 
                             THEN total ELSE 0 END) as vendas_mes_passado,
                    -- Vendas esta semana
                    SUM(CASE WHEN data_venda >= DATE_TRUNC('week', CURRENT_DATE) THEN total ELSE 0 END) as vendas_semana,
                    -- Vendas à vista hoje
                    SUM(CASE WHEN DATE(data_venda) = CURRENT_DATE AND is_fiado = false THEN total ELSE 0 END) as vendas_vista_hoje,
                    -- Fiado hoje
                    SUM(CASE WHEN DATE(data_venda) = CURRENT_DATE AND is_fiado = true THEN total ELSE 0 END) as fiado_hoje,
                    -- Fiado pago hoje
                    SUM(CASE WHEN DATE(data_venda) = CURRENT_DATE AND is_fiado = true AND pago = true THEN total ELSE 0 END) as fiado_pago_hoje,
                    -- Total fiado em aberto
                    SUM(CASE WHEN is_fiado = true AND pago = false THEN total ELSE 0 END) as total_fiado
                FROM vendas
            ),
            contadores AS (
                SELECT 
                    (SELECT COUNT(*) FROM produtos WHERE quantidade_estoque <= estoque_minimo) as estoque_baixo,
                    (SELECT COUNT(*) FROM clientes) as total_clientes,
                    (SELECT COUNT(*) FROM produtos) as total_produtos,
                    (SELECT COALESCE(SUM(total), 0) FROM consumo WHERE DATE(data_criacao) = CURRENT_DATE) as consumo_hoje
            )
            SELECT vs.*, c.*
            FROM vendas_stats vs, contadores c;
        `;

        const result = await db.query(dashboardQuery);
        const data = result.rows[0];

        const vendasMesVal = parseFloat(data.vendas_mes || 0);
        const vendasMesPassadoVal = parseFloat(data.vendas_mes_passado || 0);
        
        // Calcular crescimento
        let crescimento = 0;
        if (vendasMesPassadoVal > 0) {
            crescimento = ((vendasMesVal - vendasMesPassadoVal) / vendasMesPassadoVal) * 100;
        } else if (vendasMesVal > 0) {
            crescimento = 100;
        }

        const dashboardData = {
            vendas_hoje: parseFloat(data.vendas_hoje || 0),
            vendas_mes: vendasMesVal,
            vendas_mes_passado: vendasMesPassadoVal,
            vendas_semana: parseFloat(data.vendas_semana || 0),
            vendas_vista_hoje: parseFloat(data.vendas_vista_hoje || 0),
            fiado_hoje: parseFloat(data.fiado_hoje || 0),
            fiado_pago_hoje: parseFloat(data.fiado_pago_hoje || 0),
            total_fiado: parseFloat(data.total_fiado || 0),
            estoque_baixo: parseInt(data.estoque_baixo || 0),
            total_clientes: parseInt(data.total_clientes || 0),
            total_produtos: parseInt(data.total_produtos || 0),
            consumo_hoje: parseFloat(data.consumo_hoje || 0),
            crescimento_mes: parseFloat(crescimento.toFixed(1))
        };

        setCache(cacheKey, dashboardData);
        res.json(dashboardData);

    } catch (error) {
        console.error('Erro no dashboard:', error);
        res.status(500).json({ error: 'Erro ao carregar dashboard' });
    }
});

// Produtos com cache
app.get('/api/produtos', async (req, res) => {
    try {
        const cacheKey = 'produtos';
        const cached = getCached(cacheKey);
        if (cached) {
            return res.json(cached);
        }

        const result = await db.query(`
            SELECT p.id, p.nome, p.preco_custo, p.preco_venda, p.preco_fiado, 
                   p.quantidade_estoque, p.estoque_minimo,
                   CASE WHEN pf.produto_id IS NOT NULL THEN true ELSE false END as is_favorito
            FROM produtos p
            LEFT JOIN produtos_favoritos pf ON p.id = pf.produto_id
            ORDER BY pf.produto_id IS NOT NULL DESC, p.nome
        `);

        const produtos = result.rows.map(produto => ({
            ...produto,
            preco_custo: parseFloat(produto.preco_custo),
            preco_venda: parseFloat(produto.preco_venda),
            preco_fiado: parseFloat(produto.preco_venda), // fiado = preço de venda
            is_favorito: produto.is_favorito
        }));

        setCache(cacheKey, produtos);
        res.json(produtos);
    } catch (error) {
        console.error('Erro ao listar produtos:', error);
        res.status(500).json({ error: 'Erro ao carregar produtos' });
    }
});

app.get('/api/produtos/:id', async (req, res, next) => {
    // Deixa passar rotas como /api/produtos/favoritos
    if (!/^\d+$/.test(req.params.id)) return next();
    try {
        const { id } = req.params;
        const result = await db.query(`
            SELECT id, nome, preco_custo, preco_venda, preco_fiado, 
                   quantidade_estoque, estoque_minimo 
            FROM produtos 
            WHERE id = $1
        `, [id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Produto não encontrado' });
        }

        const produto = result.rows[0];
        produto.preco_custo = parseFloat(produto.preco_custo);
        produto.preco_venda = parseFloat(produto.preco_venda);
        produto.preco_fiado = produto.preco_venda;

        res.json(produto);
    } catch (error) {
        console.error('Erro ao buscar produto:', error);
        res.status(500).json({ error: 'Erro ao buscar produto' });
    }
});

app.post('/api/produtos', async (req, res) => {
    try {
        console.log('📦 Recebendo criação de produto:', req.body);
        
        const { nome, preco_custo, preco_venda, preco_fiado, quantidade_estoque, estoque_minimo } = req.body;

        // Validação básica
        if (!nome || nome.trim().length === 0) {
            return res.status(400).json({ error: 'Nome do produto é obrigatório' });
        }

        console.log('✅ Dados validados, inserindo produto...');

        // Fiado usa o mesmo preço de venda
        const result = await db.query(`
            INSERT INTO produtos (nome, preco_custo, preco_venda, preco_fiado, quantidade_estoque, estoque_minimo)
            VALUES ($1, $2, $3, $3, $4, $5)
            RETURNING id
        `, [nome, preco_custo || 0, preco_venda || 0, quantidade_estoque || 0, estoque_minimo || 0]);

        console.log('✅ Produto criado com ID:', result.rows[0].id);

        // Limpar cache
        cache.delete('produtos');
        cache.delete('dashboard');

        res.json({
            id: result.rows[0].id,
            message: 'Produto criado com sucesso'
        });
    } catch (error) {
        console.error('❌ Erro detalhado ao criar produto:', error);
        res.status(500).json({ error: `Erro ao criar produto: ${error.message}` });
    }
});

app.put('/api/produtos/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { nome, preco_custo, preco_venda, preco_fiado, quantidade_estoque, estoque_minimo } = req.body;

        const result = await db.query(`
            UPDATE produtos 
            SET nome = $1, preco_custo = $2, preco_venda = $3, preco_fiado = $3, 
                quantidade_estoque = $4, estoque_minimo = $5
            WHERE id = $6
        `, [nome, preco_custo || 0, preco_venda || 0, quantidade_estoque || 0, estoque_minimo || 0, id]);

        if (result.rowCount === 0) {
            return res.status(404).json({ error: 'Produto não encontrado' });
        }

        // Limpar cache
        cache.delete('produtos');
        cache.delete('dashboard');

        res.json({ message: 'Produto atualizado com sucesso' });
    } catch (error) {
        console.error('Erro ao atualizar produto:', error);
        res.status(500).json({ error: 'Erro ao atualizar produto' });
    }
});

// ===== ENDPOINTS PARA GRÁFICOS =====

// Vendas por período (para gráfico de linha)
app.get('/api/charts/sales-period', async (req, res) => {
    try {
        const { days = 7 } = req.query;
        
        const query = `
            WITH date_series AS (
                SELECT generate_series(
                    (now() AT TIME ZONE 'America/Sao_Paulo')::date - INTERVAL '${parseInt(days) - 1} days',
                    (now() AT TIME ZONE 'America/Sao_Paulo')::date,
                    '1 day'
                )::date AS date
            ),
            daily_sales AS (
                SELECT 
                    (${LOCAL('data_venda')})::date as date,
                    SUM(COALESCE(total_original, total)) as total_vendas,
                    SUM(CASE WHEN is_fiado = false THEN COALESCE(total_original, total) ELSE 0 END) as vendas_vista,
                    SUM(CASE WHEN is_fiado = true THEN COALESCE(total_original, total) ELSE 0 END) as vendas_fiado,
                    COUNT(*) as num_vendas
                FROM vendas 
                WHERE ${LOCAL('data_venda')} >= (now() AT TIME ZONE 'America/Sao_Paulo')::date - INTERVAL '${parseInt(days) - 1} days'
                GROUP BY 1
            )
            SELECT 
                ds.date,
                COALESCE(s.total_vendas, 0) as total_vendas,
                COALESCE(s.vendas_vista, 0) as vendas_vista,
                COALESCE(s.vendas_fiado, 0) as vendas_fiado,
                COALESCE(s.num_vendas, 0) as num_vendas
            FROM date_series ds
            LEFT JOIN daily_sales s ON ds.date = s.date
            ORDER BY ds.date;
        `;

        const result = await db.query(query);
        
        const data = result.rows.map(row => ({
            date: row.date,
            total_vendas: parseFloat(row.total_vendas || 0),
            vendas_vista: parseFloat(row.vendas_vista || 0),
            vendas_fiado: parseFloat(row.vendas_fiado || 0),
            num_vendas: parseInt(row.num_vendas || 0)
        }));

        res.json(data);
    } catch (error) {
        console.error('Erro ao buscar vendas por período:', error);
        res.status(500).json({ error: 'Erro ao carregar dados de vendas' });
    }
});

// Dados de consumo por período
app.get('/api/charts/consumption', async (req, res) => {
    try {
        const query = `
            WITH date_series AS (
                SELECT generate_series(
                    CURRENT_DATE - INTERVAL '6 days',
                    CURRENT_DATE,
                    '1 day'
                )::date AS date
            ),
            daily_consumption AS (
                SELECT 
                    DATE(data_criacao) as date,
                    SUM(total) as total_consumo,
                    COUNT(*) as num_itens
                FROM consumo 
                WHERE data_criacao >= CURRENT_DATE - INTERVAL '6 days'
                GROUP BY DATE(data_criacao)
            )
            SELECT 
                ds.date,
                COALESCE(c.total_consumo, 0) as total_consumo,
                COALESCE(c.num_itens, 0) as num_itens
            FROM date_series ds
            LEFT JOIN daily_consumption c ON ds.date = c.date
            ORDER BY ds.date;
        `;

        const result = await db.query(query);
        
        const data = result.rows.map(row => ({
            date: row.date,
            total_consumo: parseFloat(row.total_consumo || 0),
            num_itens: parseInt(row.num_itens || 0)
        }));

        res.json(data);
    } catch (error) {
        console.error('Erro ao buscar dados de consumo:', error);
        res.status(500).json({ error: 'Erro ao carregar dados de consumo' });
    }
});

// Status do estoque (produtos com baixo estoque)
app.get('/api/charts/stock-status', async (req, res) => {
    try {
        const query = `
            SELECT 
                nome,
                quantidade_estoque,
                estoque_minimo,
                CASE 
                    WHEN quantidade_estoque <= 0 THEN 'Esgotado'
                    WHEN quantidade_estoque <= estoque_minimo THEN 'Baixo'
                    WHEN quantidade_estoque <= estoque_minimo * 2 THEN 'Médio'
                    ELSE 'Alto'
                END as status_estoque
            FROM produtos
            ORDER BY 
                CASE 
                    WHEN quantidade_estoque <= 0 THEN 1
                    WHEN quantidade_estoque <= estoque_minimo THEN 2
                    WHEN quantidade_estoque <= estoque_minimo * 2 THEN 3
                    ELSE 4
                END,
                quantidade_estoque ASC
            LIMIT 20;
        `;

        const result = await db.query(query);
        
        const data = result.rows.map(row => ({
            nome: row.nome,
            quantidade_estoque: parseInt(row.quantidade_estoque || 0),
            estoque_minimo: parseInt(row.estoque_minimo || 0),
            status_estoque: row.status_estoque
        }));

        res.json(data);
    } catch (error) {
        console.error('Erro ao buscar status do estoque:', error);
        res.status(500).json({ error: 'Erro ao carregar status do estoque' });
    }
});

// Clientes com cache
app.get('/api/clientes', async (req, res) => {
    try {
        const cacheKey = 'clientes';
        const cached = getCached(cacheKey);
        if (cached) {
            return res.json(cached);
        }

        const result = await db.query('SELECT id, nome FROM clientes ORDER BY nome');
        
        setCache(cacheKey, result.rows);
        res.json(result.rows);
    } catch (error) {
        console.error('Erro ao listar clientes:', error);
        res.status(500).json({ error: 'Erro ao carregar clientes' });
    }
});

app.get('/api/clientes/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await db.query('SELECT id, nome FROM clientes WHERE id = $1', [id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Cliente não encontrado' });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error('Erro ao buscar cliente:', error);
        res.status(500).json({ error: 'Erro ao buscar cliente' });
    }
});

app.post('/api/clientes', async (req, res) => {
    try {
        console.log('👤 Recebendo criação de cliente:', req.body);
        
        const { nome } = req.body;

        // Validação básica
        if (!nome || nome.trim().length === 0) {
            return res.status(400).json({ error: 'Nome do cliente é obrigatório' });
        }

        console.log('✅ Dados validados, inserindo cliente...');

        const result = await db.query(`
            INSERT INTO clientes (nome)
            VALUES ($1)
            RETURNING id
        `, [nome]);

        console.log('✅ Cliente criado com ID:', result.rows[0].id);

        // Limpar cache
        cache.delete('clientes');
        cache.delete('dashboard');

        res.json({
            id: result.rows[0].id,
            message: 'Cliente criado com sucesso'
        });
    } catch (error) {
        console.error('❌ Erro detalhado ao criar cliente:', error);
        res.status(500).json({ error: `Erro ao criar cliente: ${error.message}` });
    }
});

app.put('/api/clientes/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { nome } = req.body;

        const result = await db.query('UPDATE clientes SET nome = $1 WHERE id = $2', [nome, id]);

        if (result.rowCount === 0) {
            return res.status(404).json({ error: 'Cliente não encontrado' });
        }

        // Limpar cache
        cache.delete('clientes');

        res.json({ message: 'Cliente atualizado com sucesso' });
    } catch (error) {
        console.error('Erro ao atualizar cliente:', error);
        res.status(500).json({ error: 'Erro ao atualizar cliente' });
    }
});

// Data/hora no horário de Brasília com fuso explícito (ex.: 2026-11-30T11:05:00-03:00).
// O banco (Neon) grava em UTC; sem isso o Node lia como se fosse Brasília e a hora ficava 3h adiantada.
const ISO_BR = (col) => `to_char(${LOCAL(col)}, 'YYYY-MM-DD"T"HH24:MI:SS') || '-03:00'`;

// Vendas (grava custo de cada item, valor original e forma de pagamento)
const FORMAS_PAGAMENTO = ['dinheiro', 'pix', 'cartao', 'fiado'];

app.post('/api/vendas', async (req, res) => {
    const client = await db.getClient();
    
    try {
        const { cliente_id, is_fiado, itens } = req.body || {};
        const fiado = !!is_fiado;

        if (!Array.isArray(itens) || itens.length === 0) {
            return res.status(400).json({ error: 'A venda precisa ter pelo menos um produto' });
        }
        if (fiado && !cliente_id) {
            return res.status(400).json({ error: 'Venda fiado precisa de um cliente' });
        }

        let forma = String(req.body.forma_pagamento || '').toLowerCase();
        if (fiado) forma = 'fiado';
        if (!FORMAS_PAGAMENTO.includes(forma) || (forma === 'fiado' && !fiado)) forma = 'dinheiro';

        await client.query('BEGIN');

        // Validar estoque e pegar o custo atual de cada produto (trava as linhas)
        const custos = new Map();
        const nomes = new Map();
        const qtdPorProduto = new Map();
        for (const item of itens) {
            const pid = parseInt(item.produto_id);
            const qtd = parseInt(item.quantidade);
            if (!pid || !(qtd > 0)) throw new Error('Item da venda inválido');
            qtdPorProduto.set(pid, (qtdPorProduto.get(pid) || 0) + qtd);
        }
        for (const [pid, qtd] of qtdPorProduto) {
            const r = await client.query(
                'SELECT nome, quantidade_estoque, preco_custo FROM produtos WHERE id = $1 FOR UPDATE', [pid]);
            if (r.rows.length === 0) throw new Error(`Produto ${pid} não encontrado`);
            if (r.rows[0].quantidade_estoque < qtd) {
                throw new Error(`Estoque insuficiente para "${r.rows[0].nome}" (tem ${r.rows[0].quantidade_estoque})`);
            }
            custos.set(pid, parseFloat(r.rows[0].preco_custo) || 0);
            nomes.set(pid, r.rows[0].nome);
        }

        const somaItens = itens.reduce((s, item) =>
            s + (parseFloat(item.preco_total) || (parseInt(item.quantidade) * parseFloat(item.preco_unitario)) || 0), 0);
        let total = parseFloat(req.body.total);
        if (!Number.isFinite(total) || total < 0) total = somaItens;
        total = Math.round(total * 100) / 100;

        const vendaResult = await client.query(`
            INSERT INTO vendas (cliente_id, total, total_original, is_fiado, pago, forma_pagamento, data_venda)
            VALUES ($1, $2, $2, $3, $4, $5, CURRENT_TIMESTAMP)
            RETURNING id
        `, [cliente_id || null, total, fiado, !fiado, forma]);

        const vendaId = vendaResult.rows[0].id;

        const valores = [];
        const params = [vendaId];
        itens.forEach((item, i) => {
            const pid = parseInt(item.produto_id);
            const qtd = parseInt(item.quantidade);
            const unit = parseFloat(item.preco_unitario) || 0;
            const subtotal = parseFloat(item.preco_total) || qtd * unit;
            const b = 2 + i * 5;
            valores.push(`($1, $${b}, $${b + 1}, $${b + 2}, $${b + 3}, $${b + 4})`);
            params.push(pid, qtd, unit, subtotal, custos.get(pid) || 0);
        });
        await client.query(`
            INSERT INTO itens_venda (venda_id, produto_id, quantidade, preco_unitario, subtotal, custo_unitario)
            VALUES ${valores.join(', ')}
        `, params);

        for (const [pid, qtd] of qtdPorProduto) {
            await client.query(
                'UPDATE produtos SET quantidade_estoque = quantidade_estoque - $1 WHERE id = $2', [qtd, pid]);
        }

        await client.query('COMMIT');

        cache.clear();

        const custoTotal = itens.reduce((s, item) =>
            s + (custos.get(parseInt(item.produto_id)) || 0) * parseInt(item.quantidade), 0);

        res.json({
            id: vendaId,
            total,
            forma_pagamento: forma,
            lucro: Math.round((total - custoTotal) * 100) / 100,
            message: 'Venda realizada com sucesso'
        });

    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Erro ao criar venda:', error);
        res.status(400).json({ error: error.message || 'Erro ao processar venda' });
    } finally {
        client.release();
    }
});

// Histórico de vendas (filtros por período, data específica ou intervalo)
app.get('/api/vendas/historico', async (req, res) => {
    try {
        const { periodo = 'hoje', status = 'todos', inicio, fim, data, forma, busca } = req.query;
        const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
        const DL = LOCAL('v.data_venda');
        const HOJE = `(now() AT TIME ZONE 'America/Sao_Paulo')::date`;

        const conds = ['1=1'];
        const params = [];
        const add = (sql, val) => { params.push(val); conds.push(sql.replace('?', `$${params.length}`)); };

        if (DATE_RE.test(data || '')) {
            add(`${DL}::date = ?::date`, data);
        } else if (DATE_RE.test(inicio || '') && DATE_RE.test(fim || '')) {
            add(`${DL} >= ?::date`, inicio);
            add(`${DL} < (?::date + 1)`, fim);
        } else {
            switch (periodo) {
                case 'hoje': conds.push(`${DL}::date = ${HOJE}`); break;
                case 'ontem': conds.push(`${DL}::date = ${HOJE} - 1`); break;
                case 'semana': conds.push(`${DL} >= date_trunc('week', ${HOJE})`); break;
                case 'mes': conds.push(`${DL} >= date_trunc('month', ${HOJE})`); break;
                case 'todos': default: break;
            }
        }

        if (status === 'pago') conds.push('(v.is_fiado = false OR v.pago = true)');
        else if (status === 'fiado') conds.push('v.is_fiado = true AND v.pago = false');

        if (forma && ['dinheiro', 'pix', 'cartao', 'fiado'].includes(forma)) {
            add(`COALESCE(v.forma_pagamento, CASE WHEN v.is_fiado THEN 'fiado' ELSE 'dinheiro' END) = ?`, forma);
        }
        if (busca && String(busca).trim()) {
            add(`(c.nome ILIKE ? OR EXISTS (SELECT 1 FROM itens_venda i2 JOIN produtos p2 ON p2.id = i2.produto_id
                   WHERE i2.venda_id = v.id AND p2.nome ILIKE $${params.length + 1}))`, `%${String(busca).trim()}%`);
        }

        const query = `
            SELECT 
                v.id,
                v.total,
                COALESCE(v.total_original, v.total) AS total_original,
                v.is_fiado,
                v.pago,
                ${ISO_BR('v.data_venda')} AS data_venda,
                to_char(${DL}, 'YYYY-MM-DD"T"HH24:MI:SS') AS data_local,
                COALESCE(v.forma_pagamento, CASE WHEN v.is_fiado THEN 'fiado' ELSE 'dinheiro' END) AS forma_pagamento,
                COALESCE(c.nome, 'Balcão') AS cliente_nome,
                COUNT(iv.id) as total_itens,
                COALESCE(SUM(iv.quantidade * COALESCE(iv.custo_unitario, 0)), 0) AS custo,
                COALESCE(
                    json_agg(
                        json_build_object(
                            'produto_nome', COALESCE(p.nome, 'Produto removido'),
                            'quantidade', iv.quantidade,
                            'preco_unitario', iv.preco_unitario,
                            'subtotal', iv.subtotal
                        )
                    ) FILTER (WHERE iv.id IS NOT NULL), '[]'
                ) as itens
            FROM vendas v
            LEFT JOIN clientes c ON v.cliente_id = c.id
            LEFT JOIN itens_venda iv ON v.id = iv.venda_id
            LEFT JOIN produtos p ON iv.produto_id = p.id
            WHERE ${conds.join(' AND ')}
            GROUP BY v.id, c.nome
            ORDER BY v.id DESC
            LIMIT 1000
        `;
        
        const result = await db.query(query, params);
        res.json(result.rows.map(r => ({
            ...r,
            total_original: parseFloat(r.total_original),
            custo: parseFloat(r.custo),
            lucro: Math.round((parseFloat(r.total_original) - parseFloat(r.custo)) * 100) / 100
        })));
        
    } catch (error) {
        console.error('Erro ao buscar histórico de vendas:', error);
        res.status(500).json({ error: 'Erro ao buscar histórico de vendas' });
    }
});

// Fiados com cache e query otimizada
app.get('/api/fiados', async (req, res) => {
    try {
        const cacheKey = 'fiados';
        const cached = getCached(cacheKey);
        if (cached) {
            return res.json(cached);
        }

        const result = await db.query(`
            SELECT c.id, c.nome, COALESCE(SUM(v.total), 0) as total_devido
            FROM clientes c
            INNER JOIN vendas v ON c.id = v.cliente_id 
            WHERE v.is_fiado = true AND v.pago = false
            GROUP BY c.id, c.nome
            HAVING SUM(v.total) > 0
            ORDER BY total_devido DESC
        `);

        const fiados = result.rows.map(fiado => ({
            ...fiado,
            total_devido: parseFloat(fiado.total_devido)
        }));

        setCache(cacheKey, fiados);
        res.json(fiados);
    } catch (error) {
        console.error('Erro ao listar fiados:', error);
        res.status(500).json({ error: 'Erro ao carregar fiados' });
    }
});

// Resto das rotas de fiados (sem mudanças significativas, apenas limpeza de cache)
app.get('/api/fiados/cliente/:id', async (req, res) => {
    try {
        const { id } = req.params;

        // Query otimizada com JOIN
        const result = await db.query(`
            SELECT 
                v.id, ${ISO_BR('v.data_venda')} AS data_venda_br, v.data_venda, v.total, v.pago, c.nome as cliente_nome, v.cliente_id,
                json_agg(
                    json_build_object(
                        'quantidade', iv.quantidade,
                        'preco_unitario', iv.preco_unitario,
                        'produto_nome', p.nome
                    )
                ) as itens
            FROM vendas v
            JOIN clientes c ON v.cliente_id = c.id
            LEFT JOIN itens_venda iv ON v.id = iv.venda_id
            LEFT JOIN produtos p ON iv.produto_id = p.id
            WHERE v.cliente_id = $1 AND v.is_fiado = true
            GROUP BY v.id, v.data_venda, v.total, v.pago, c.nome, v.cliente_id
            ORDER BY v.data_venda DESC
        `, [id]);

        const vendasDetalhadas = result.rows.map(venda => ({
            id: venda.id,
            data_venda: venda.data_venda_br,
            total: parseFloat(venda.total),
            pago: venda.pago,
            cliente_nome: venda.cliente_nome,
            cliente_id: venda.cliente_id,
            itens: venda.itens.map(item => ({
                quantidade: item.quantidade,
                preco_unitario: parseFloat(item.preco_unitario),
                produto_nome: item.produto_nome
            }))
        }));

        res.json(vendasDetalhadas);
    } catch (error) {
        console.error('Erro ao buscar fiados do cliente:', error);
        res.status(500).json({ error: 'Erro ao carregar dados do cliente' });
    }
});

// ===== PAGAMENTOS DE FIADO =====
// Cada recebimento é gravado em pagamentos_fiado (é isso que entra no lucro do dia).
// O campo vendas.total continua sendo o SALDO devedor da venda.
function formaRecebimento(body) {
    const f = String(body?.forma_pagamento || 'dinheiro').toLowerCase();
    return ['dinheiro', 'pix', 'cartao'].includes(f) ? f : 'dinheiro';
}

// Aplica um valor sobre as vendas em aberto (mais antigas primeiro) dentro de uma transação
async function aplicarPagamento(client, vendas, valor, forma, observacao) {
    let restante = Math.round(valor * 100) / 100;
    const quitadas = [];
    const atualizadas = [];
    for (const venda of vendas) {
        if (restante <= 0.004) break;
        const saldo = parseFloat(venda.total);
        if (saldo <= 0) continue;
        const pago = Math.min(saldo, restante);
        const novoSaldo = Math.round((saldo - pago) * 100) / 100;
        await client.query(`
            INSERT INTO pagamentos_fiado (venda_id, cliente_id, valor_pagamento, data_pagamento, forma_pagamento, observacao)
            VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5)`,
            [venda.id, venda.cliente_id, pago, forma, observacao]);
        if (novoSaldo <= 0.004) {
            await client.query(`UPDATE vendas SET pago = true, data_pagamento = CURRENT_TIMESTAMP WHERE id = $1`, [venda.id]);
            quitadas.push({ id: venda.id, valor_original: saldo, valor_pago: pago });
        } else {
            await client.query(`UPDATE vendas SET total = $1 WHERE id = $2`, [novoSaldo, venda.id]);
            atualizadas.push({ id: venda.id, valor_original: saldo, valor_pago: pago, novo_total: novoSaldo });
        }
        restante = Math.round((restante - pago) * 100) / 100;
    }
    return { quitadas, atualizadas };
}

// Quitar uma venda
app.post('/api/fiados/pay/:vendaId', async (req, res) => {
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        const v = await client.query(`
            SELECT id, cliente_id, total FROM vendas
             WHERE id = $1 AND is_fiado = true AND pago = false FOR UPDATE`, [req.params.vendaId]);
        if (!v.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Venda não encontrada ou já paga' });
        }
        await aplicarPagamento(client, v.rows, parseFloat(v.rows[0].total), formaRecebimento(req.body), 'Quitação da venda');
        await client.query('COMMIT');
        cache.clear();
        res.json({ success: true, message: 'Pagamento registrado com sucesso', venda_quitada: v.rows[0] });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('❌ Erro ao registrar pagamento:', error);
        res.status(500).json({ error: 'Erro ao processar pagamento', details: error.message });
    } finally {
        client.release();
    }
});

// Pagamento parcial de uma venda
app.post('/api/fiados/pay-partial/:vendaId', async (req, res) => {
    const client = await db.getClient();
    try {
        const valor = parseFloat(req.body?.amount);
        if (!(valor > 0)) return res.status(400).json({ error: 'Valor de pagamento inválido' });
        await client.query('BEGIN');
        const v = await client.query(`
            SELECT id, cliente_id, total, pago FROM vendas WHERE id = $1 AND is_fiado = true FOR UPDATE`,
            [req.params.vendaId]);
        if (!v.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Venda não encontrada' }); }
        if (v.rows[0].pago) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Venda já está paga' }); }
        const saldo = parseFloat(v.rows[0].total);
        if (valor > saldo + 0.004) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Valor do pagamento não pode ser maior que o total da venda' });
        }
        const r = await aplicarPagamento(client, v.rows, valor, formaRecebimento(req.body), 'Pagamento parcial');
        await client.query('COMMIT');
        cache.clear();
        const total = r.quitadas.length > 0;
        res.json({
            success: true,
            message: total ? 'Pagamento total registrado com sucesso' : 'Pagamento parcial registrado com sucesso',
            tipo_pagamento: total ? 'total' : 'parcial',
            valor_pago: valor,
            saldo_restante: total ? 0 : r.atualizadas[0].novo_total
        });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('❌ Erro ao registrar pagamento parcial:', error);
        res.status(500).json({ error: 'Erro ao processar pagamento parcial', details: error.message });
    } finally {
        client.release();
    }
});

// Pagamento parcial do cliente (abate das vendas mais antigas)
app.post('/api/fiados/pay-partial-client/:clienteId', async (req, res) => {
    const client = await db.getClient();
    try {
        const valor = parseFloat(req.body?.amount);
        if (!(valor > 0)) return res.status(400).json({ error: 'Valor de pagamento inválido' });
        await client.query('BEGIN');
        const vendas = await client.query(`
            SELECT id, cliente_id, total FROM vendas
             WHERE cliente_id = $1 AND is_fiado = true AND pago = false
             ORDER BY data_venda ASC FOR UPDATE`, [req.params.clienteId]);
        if (!vendas.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Nenhuma venda em aberto encontrada para este cliente' });
        }
        const devido = vendas.rows.reduce((s, v) => s + parseFloat(v.total), 0);
        if (valor > devido + 0.004) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Valor do pagamento não pode ser maior que o total devido' });
        }
        const r = await aplicarPagamento(client, vendas.rows, valor, formaRecebimento(req.body), 'Pagamento do cliente');
        await client.query('COMMIT');
        cache.clear();
        res.json({
            success: true,
            message: 'Pagamento registrado com sucesso',
            valor_pago: valor,
            vendas_quitadas: r.quitadas,
            vendas_atualizadas: r.atualizadas,
            total_vendas_afetadas: r.quitadas.length + r.atualizadas.length
        });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('❌ Erro ao registrar pagamento parcial do cliente:', error);
        res.status(500).json({ error: 'Erro ao processar pagamento parcial', details: error.message });
    } finally {
        client.release();
    }
});

// Quitar todas as vendas do cliente
app.post('/api/fiados/payall/:clienteId', async (req, res) => {
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        const vendas = await client.query(`
            SELECT id, cliente_id, total FROM vendas
             WHERE cliente_id = $1 AND is_fiado = true AND pago = false
             ORDER BY data_venda ASC FOR UPDATE`, [req.params.clienteId]);
        if (!vendas.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Nenhuma venda encontrada para quitar' });
        }
        const devido = vendas.rows.reduce((s, v) => s + parseFloat(v.total), 0);
        await aplicarPagamento(client, vendas.rows, devido, formaRecebimento(req.body), 'Quitação total do cliente');
        await client.query('COMMIT');
        cache.clear();
        res.json({
            success: true,
            message: `${vendas.rows.length} venda(s) quitada(s) com sucesso`,
            vendas_quitadas: vendas.rows
        });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('❌ Erro ao quitar vendas:', error);
        res.status(500).json({ error: 'Erro ao processar pagamento', details: error.message });
    } finally {
        client.release();
    }
});

// ===== ROTAS DE CONSUMO =====

// Listar consumos
app.get('/api/consumo', async (req, res) => {
    try {
        const cacheKey = 'consumo_list';
        const cached = getCached(cacheKey);
        if (cached) {
            return res.json({ success: true, data: cached });
        }

        const query = `
            SELECT 
                c.id,
                c.produto_id,
                c.produto_nome,
                c.quantidade,
                c.preco_unitario,
                c.total,
                c.observacao,
                c.data_criacao as data,
                p.nome as produto_nome_atual
            FROM consumo c
            LEFT JOIN produtos p ON c.produto_id = p.id
            ORDER BY c.data_criacao DESC
        `;

        const result = await db.query(query);
        const consumos = result.rows;

        setCache(cacheKey, consumos);
        res.json({ success: true, data: consumos });
    } catch (error) {
        console.error('❌ Erro ao listar consumos:', error);
        res.status(500).json({ 
            error: 'Erro ao carregar consumos',
            details: error.message
        });
    }
});

// Criar novo consumo
app.post('/api/consumo', async (req, res) => {
    try {
        const { produto_id, produto_nome, quantidade, preco_unitario, total, observacao } = req.body;

        // Validações
        if (!produto_id || !quantidade || !preco_unitario) {
            return res.status(400).json({ 
                error: 'Produto, quantidade e preço são obrigatórios' 
            });
        }

        if (quantidade <= 0 || preco_unitario <= 0) {
            return res.status(400).json({ 
                error: 'Quantidade e preço devem ser maiores que zero' 
            });
        }

        // Verificar se produto existe e tem estoque suficiente
        const produtoResult = await db.query(
            'SELECT * FROM produtos WHERE id = $1',
            [produto_id]
        );

        if (produtoResult.rows.length === 0) {
            return res.status(404).json({ error: 'Produto não encontrado' });
        }

        const produto = produtoResult.rows[0];
        if (quantidade > produto.quantidade_estoque) {
            return res.status(400).json({ 
                error: 'Quantidade maior que estoque disponível' 
            });
        }

        // Iniciar transação (numa conexão dedicada)
        const tx = await db.getClient();
        await tx.query('BEGIN');

        try {
            // Inserir consumo
            const insertConsumoQuery = `
                INSERT INTO consumo (
                    produto_id, produto_nome, quantidade, 
                    preco_unitario, total, observacao, data_criacao
                ) VALUES ($1, $2, $3, $4, $5, $6, NOW())
                RETURNING *
            `;

            const consumoResult = await tx.query(insertConsumoQuery, [
                produto_id,
                produto_nome || produto.nome,
                quantidade,
                parseFloat(produto.preco_custo) || preco_unitario,
                (parseFloat(produto.preco_custo) || preco_unitario) * quantidade,
                observacao
            ]);

            // Atualizar estoque do produto
            const updateEstoqueQuery = `
                UPDATE produtos 
                SET quantidade_estoque = quantidade_estoque - $1
                WHERE id = $2
                RETURNING *
            `;

            await tx.query(updateEstoqueQuery, [quantidade, produto_id]);

            // Confirmar transação
            await tx.query('COMMIT');

            // Limpar cache relacionado
            cache.clear();

            console.log(`✅ Consumo criado: ${produto_nome || produto.nome} - Qtd: ${quantidade}`);

            res.status(201).json({
                success: true,
                message: 'Consumo registrado com sucesso',
                data: consumoResult.rows[0]
            });

        } catch (error) {
            await tx.query('ROLLBACK');
            throw error;
        } finally {
            tx.release();
        }

    } catch (error) {
        console.error('❌ Erro ao criar consumo:', error);
        res.status(500).json({ 
            error: 'Erro ao registrar consumo',
            details: error.message
        });
    }
});

// Deletar consumo
app.delete('/api/consumo/:id', async (req, res) => {
    try {
        const { id } = req.params;

        // Buscar dados do consumo antes de deletar
        const consumoResult = await db.query(
            'SELECT * FROM consumo WHERE id = $1',
            [id]
        );

        if (consumoResult.rows.length === 0) {
            return res.status(404).json({ error: 'Consumo não encontrado' });
        }

        const consumo = consumoResult.rows[0];

        // Iniciar transação (numa conexão dedicada)
        const tx = await db.getClient();
        await tx.query('BEGIN');

        try {
            // Restaurar estoque do produto
            const updateEstoqueQuery = `
                UPDATE produtos 
                SET quantidade_estoque = quantidade_estoque + $1
                WHERE id = $2
            `;

            await tx.query(updateEstoqueQuery, [consumo.quantidade, consumo.produto_id]);

            // Deletar consumo
            await tx.query('DELETE FROM consumo WHERE id = $1', [id]);

            // Confirmar transação
            await tx.query('COMMIT');

            // Limpar cache relacionado
            cache.clear();

            console.log(`✅ Consumo deletado: ID ${id}`);

            res.json({
                success: true,
                message: 'Consumo excluído com sucesso'
            });

        } catch (error) {
            await tx.query('ROLLBACK');
            throw error;
        } finally {
            tx.release();
        }

    } catch (error) {
        console.error('❌ Erro ao deletar consumo:', error);
        res.status(500).json({ 
            error: 'Erro ao excluir consumo',
            details: error.message
        });
    }
});

// ===== ROTAS DA SINUCA =====

// Listar dados da sinuca
app.get('/api/sinuca', async (req, res) => {
    try {
        const query = `
            SELECT 
                COALESCE(data, '{}') as data
            FROM sinuca_data 
            WHERE id = 1
        `;

        const result = await db.query(query);
        
        let sinucaData = {
            fichasVendidas: 0,
            faturamento: 0,
            custoTotal: 0,
            lucro: 0,
            historico: [],
            ultimoReset: new Date().toISOString()
        };

        if (result.rows.length > 0 && result.rows[0].data) {
            sinucaData = { ...sinucaData, ...result.rows[0].data };
        }

        res.json({ success: true, data: sinucaData });
    } catch (error) {
        console.error('❌ Erro ao buscar dados da sinuca:', error);
        
        // Se a tabela não existe, criar e retornar dados padrão
        try {
            await ensureSinucaTableExists();
            const defaultData = {
                fichasVendidas: 0,
                faturamento: 0,
                custoTotal: 0,
                lucro: 0,
                historico: [],
                ultimoReset: new Date().toISOString()
            };
            res.json({ success: true, data: defaultData });
        } catch (createError) {
            console.error('❌ Erro ao criar tabela sinuca:', createError);
            res.status(500).json({ 
                error: 'Erro ao carregar dados da sinuca',
                details: error.message
            });
        }
    }
});

// Atualizar dados da sinuca
app.post('/api/sinuca', async (req, res) => {
    try {
        const { data } = req.body;

        if (!data) {
            return res.status(400).json({ error: 'Dados da sinuca são obrigatórios' });
        }

        // Garantir que a tabela existe
        await ensureSinucaTableExists();

        const query = `
            INSERT INTO sinuca_data (id, data, updated_at)
            VALUES (1, $1, NOW())
            ON CONFLICT (id) DO UPDATE SET
                data = $1,
                updated_at = NOW()
        `;

        await db.query(query, [JSON.stringify(data)]);

        res.json({
            success: true,
            message: 'Dados da sinuca atualizados com sucesso'
        });
    } catch (error) {
        console.error('❌ Erro ao atualizar dados da sinuca:', error);
        res.status(500).json({ 
            error: 'Erro ao salvar dados da sinuca',
            details: error.message
        });
    }
});

// Resetar dados da sinuca
app.post('/api/sinuca/reset', async (req, res) => {
    try {
        const resetData = {
            fichasVendidas: 0,
            faturamento: 0,
            custoTotal: 0,
            lucro: 0,
            historico: [],
            ultimoReset: new Date().toISOString()
        };

        // Garantir que a tabela existe
        await ensureSinucaTableExists();

        const query = `
            INSERT INTO sinuca_data (id, data, updated_at)
            VALUES (1, $1, NOW())
            ON CONFLICT (id) DO UPDATE SET
                data = $1,
                updated_at = NOW()
        `;

        await db.query(query, [JSON.stringify(resetData)]);

        res.json({
            success: true,
            message: 'Dados da sinuca resetados com sucesso',
            data: resetData
        });
    } catch (error) {
        console.error('❌ Erro ao resetar dados da sinuca:', error);
        res.status(500).json({ 
            error: 'Erro ao resetar dados da sinuca',
            details: error.message
        });
    }
});

// Função para garantir que a tabela sinuca_data existe
async function ensureSinucaTableExists() {
    try {
        const checkTableQuery = `
            SELECT EXISTS (
                SELECT FROM information_schema.tables 
                WHERE table_name = 'sinuca_data'
            );
        `;
        
        const result = await db.query(checkTableQuery);
        const tableExists = result.rows[0].exists;
        
        if (!tableExists) {
            console.log('📋 Criando tabela sinuca_data...');
            
            const createTableQuery = `
                CREATE TABLE sinuca_data (
                    id INTEGER PRIMARY KEY DEFAULT 1,
                    data JSONB NOT NULL DEFAULT '{}',
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    CONSTRAINT single_row CHECK (id = 1)
                );
                
                INSERT INTO sinuca_data (id, data) VALUES (1, '{}');
            `;
            
            await db.query(createTableQuery);
            console.log('✅ Tabela sinuca_data criada com sucesso!');
        }
    } catch (error) {
        console.error('❌ Erro ao verificar/criar tabela sinuca_data:', error);
        throw error;
    }
}

// ===== ENDPOINTS DE EXCLUSÃO =====

// Excluir produto
app.delete('/api/produtos/:id', async (req, res) => {
    try {
        const { id } = req.params;
        
        // Verificar se o produto existe
        const produtoCheck = await db.query('SELECT id, nome FROM produtos WHERE id = $1', [id]);
        if (produtoCheck.rows.length === 0) {
            return res.status(404).json({ error: 'Produto não encontrado' });
        }
        
        const produto = produtoCheck.rows[0];
        
        // Verificar se existem vendas com este produto
        const vendasCheck = await db.query('SELECT COUNT(*) as count FROM itens_venda WHERE produto_id = $1', [id]);
        const hasVendas = parseInt(vendasCheck.rows[0].count) > 0;
        
        if (hasVendas) {
            return res.status(400).json({ 
                error: 'Não é possível excluir o produto pois existem vendas associadas a ele.',
                details: 'Para manter a integridade dos dados históricos, produtos com vendas não podem ser excluídos.'
            });
        }
        
        // Excluir produto
        await db.query('DELETE FROM produtos WHERE id = $1', [id]);
        
        // Limpar cache após exclusão
        cache.clear();
        
        console.log(`✅ Produto excluído: ${produto.nome} (ID: ${id})`);
        res.json({ 
            success: true, 
            message: `Produto "${produto.nome}" excluído com sucesso`,
            produto: produto
        });
        
    } catch (error) {
        console.error('Erro ao excluir produto:', error);
        res.status(500).json({ error: 'Erro ao excluir produto' });
    }
});

// ===== PRODUTOS FAVORITOS =====

// Listar produtos favoritos
app.get('/api/produtos/favoritos', async (req, res) => {
    try {
        const result = await db.query(`
            SELECT p.id, p.nome, p.preco_custo, p.preco_venda, p.preco_fiado, 
                   p.quantidade_estoque, p.estoque_minimo, pf.created_at as favorito_desde
            FROM produtos p
            INNER JOIN produtos_favoritos pf ON p.id = pf.produto_id
            ORDER BY pf.created_at DESC
        `);

        const favoritos = result.rows.map(produto => ({
            ...produto,
            preco_custo: parseFloat(produto.preco_custo),
            preco_venda: parseFloat(produto.preco_venda),
            preco_fiado: parseFloat(produto.preco_venda),
            is_favorito: true
        }));

        res.json(favoritos);
    } catch (error) {
        console.error('Erro ao listar produtos favoritos:', error);
        res.status(500).json({ error: 'Erro ao carregar produtos favoritos' });
    }
});

// Adicionar produto aos favoritos
app.post('/api/produtos/:id/favorito', async (req, res) => {
    try {
        const { id } = req.params;
        
        // Verificar se o produto existe
        const produtoCheck = await db.query('SELECT id, nome FROM produtos WHERE id = $1', [id]);
        if (produtoCheck.rows.length === 0) {
            return res.status(404).json({ error: 'Produto não encontrado' });
        }
        
        const produto = produtoCheck.rows[0];
        
        // Verificar se já está nos favoritos
        const favoritoCheck = await db.query('SELECT id FROM produtos_favoritos WHERE produto_id = $1', [id]);
        if (favoritoCheck.rows.length > 0) {
            return res.status(400).json({ error: 'Produto já está nos favoritos' });
        }
        
        // Adicionar aos favoritos
        await db.query('INSERT INTO produtos_favoritos (produto_id) VALUES ($1)', [id]);
        
        console.log(`⭐ Produto adicionado aos favoritos: ${produto.nome} (ID: ${id})`);
        res.json({ 
            success: true, 
            message: `Produto "${produto.nome}" adicionado aos favoritos`,
            produto: produto
        });
        
    } catch (error) {
        console.error('Erro ao adicionar produto aos favoritos:', error);
        res.status(500).json({ error: 'Erro ao adicionar produto aos favoritos' });
    }
});

// Remover produto dos favoritos
app.delete('/api/produtos/:id/favorito', async (req, res) => {
    try {
        const { id } = req.params;
        
        // Verificar se o produto existe
        const produtoCheck = await db.query('SELECT id, nome FROM produtos WHERE id = $1', [id]);
        if (produtoCheck.rows.length === 0) {
            return res.status(404).json({ error: 'Produto não encontrado' });
        }
        
        const produto = produtoCheck.rows[0];
        
        // Verificar se está nos favoritos
        const favoritoCheck = await db.query('SELECT id FROM produtos_favoritos WHERE produto_id = $1', [id]);
        if (favoritoCheck.rows.length === 0) {
            return res.status(404).json({ error: 'Produto não está nos favoritos' });
        }
        
        // Remover dos favoritos
        await db.query('DELETE FROM produtos_favoritos WHERE produto_id = $1', [id]);
        
        console.log(`💫 Produto removido dos favoritos: ${produto.nome} (ID: ${id})`);
        res.json({ 
            success: true, 
            message: `Produto "${produto.nome}" removido dos favoritos`,
            produto: produto
        });
        
    } catch (error) {
        console.error('Erro ao remover produto dos favoritos:', error);
        res.status(500).json({ error: 'Erro ao remover produto dos favoritos' });
    }
});

// Verificar se produto é favorito
app.get('/api/produtos/:id/favorito', async (req, res) => {
    try {
        const { id } = req.params;
        
        const result = await db.query('SELECT id FROM produtos_favoritos WHERE produto_id = $1', [id]);
        const isFavorito = result.rows.length > 0;
        
        res.json({ is_favorito: isFavorito });
        
    } catch (error) {
        console.error('Erro ao verificar se produto é favorito:', error);
        res.status(500).json({ error: 'Erro ao verificar status de favorito' });
    }
});

// Excluir cliente
app.delete('/api/clientes/:id', async (req, res) => {
    try {
        const { id } = req.params;
        
        // Verificar se o cliente existe
        const clienteCheck = await db.query('SELECT id, nome FROM clientes WHERE id = $1', [id]);
        if (clienteCheck.rows.length === 0) {
            return res.status(404).json({ error: 'Cliente não encontrado' });
        }
        
        const cliente = clienteCheck.rows[0];
        
        // Verificar se existem vendas pendentes (fiado não pago)
        const fiadoPendente = await db.query(
            'SELECT COUNT(*) as count FROM vendas WHERE cliente_id = $1 AND is_fiado = true AND pago = false', 
            [id]
        );
        const hasFiadoPendente = parseInt(fiadoPendente.rows[0].count) > 0;
        
        if (hasFiadoPendente) {
            return res.status(400).json({ 
                error: 'Não é possível excluir o cliente pois possui dívidas pendentes.',
                details: 'Quite todas as dívidas ou cancele-as antes de excluir o cliente.'
            });
        }
        
        // Verificar se existem vendas históricas
        const vendasCheck = await db.query('SELECT COUNT(*) as count FROM vendas WHERE cliente_id = $1', [id]);
        const hasVendas = parseInt(vendasCheck.rows[0].count) > 0;
        
        if (hasVendas) {
            return res.status(400).json({ 
                error: 'Não é possível excluir o cliente pois existem vendas associadas.',
                details: 'Para manter a integridade dos dados históricos, clientes com vendas não podem ser excluídos.'
            });
        }
        
        // Excluir cliente
        await db.query('DELETE FROM clientes WHERE id = $1', [id]);
        
        // Limpar cache após exclusão
        cache.clear();
        
        console.log(`✅ Cliente excluído: ${cliente.nome} (ID: ${id})`);
        res.json({ 
            success: true, 
            message: `Cliente "${cliente.nome}" excluído com sucesso`,
            cliente: cliente
        });
        
    } catch (error) {
        console.error('Erro ao excluir cliente:', error);
        res.status(500).json({ error: 'Erro ao excluir cliente' });
    }
});

// Excluir venda (fiado)
app.delete('/api/vendas/:id', async (req, res) => {
    try {
        const { id } = req.params;
        
        // Verificar se a venda existe
        const vendaCheck = await db.query(`
            SELECT v.id, v.total, v.is_fiado, v.pago, c.nome as cliente_nome
            FROM vendas v
            JOIN clientes c ON v.cliente_id = c.id
            WHERE v.id = $1
        `, [id]);
        
        if (vendaCheck.rows.length === 0) {
            return res.status(404).json({ error: 'Venda não encontrada' });
        }
        
        const venda = vendaCheck.rows[0];
        
        // Verificar se é uma venda já paga (só permitir exclusão de fiado pendente)
        if (venda.is_fiado && venda.pago) {
            return res.status(400).json({ 
                error: 'Não é possível excluir venda fiado já quitada.',
                details: 'Para manter a integridade dos dados, vendas pagas não podem ser excluídas.'
            });
        }
        
        // Verificar se é venda à vista (mais cuidadoso)
        if (!venda.is_fiado) {
            return res.status(400).json({ 
                error: 'Não é possível excluir venda à vista.',
                details: 'Apenas vendas fiado pendentes podem ser excluídas.'
            });
        }
        
        // Iniciar transação
        const client = await db.pool.connect();
        try {
            await client.query('BEGIN');
            
            // Se o cliente já pagou parte, guarda o que foi recebido e só zera o saldo
            const pagos = await client.query('SELECT COUNT(*)::int AS n FROM pagamentos_fiado WHERE venda_id = $1', [id]);
            if (pagos.rows[0].n > 0) {
                await client.query(`UPDATE vendas SET total = 0, pago = true, data_pagamento = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
            } else {
                // Excluir itens da venda primeiro
                await client.query('DELETE FROM itens_venda WHERE venda_id = $1', [id]);
                // Excluir a venda
                await client.query('DELETE FROM vendas WHERE id = $1', [id]);
            }
            
            await client.query('COMMIT');
            
            // Limpar cache após exclusão
            cache.clear();
            console.log('💾 Cache do backend limpo após exclusão de venda fiado');
            
            console.log(`✅ Venda fiado excluída: ${venda.cliente_nome} - ${venda.total} (ID: ${id})`);
            res.json({ 
                success: true, 
                message: `Venda fiado de "${venda.cliente_nome}" excluída com sucesso`,
                venda: venda
            });
            
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
        
    } catch (error) {
        console.error('Erro ao excluir venda:', error);
        res.status(500).json({ error: 'Erro ao excluir venda' });
    }
});

// Cancelar todas as dívidas de um cliente
app.post('/api/fiados/:clienteId/clear', async (req, res) => {
    try {
        const { clienteId } = req.params;
        
        // Verificar se o cliente existe
        const clienteCheck = await db.query('SELECT id, nome FROM clientes WHERE id = $1', [clienteId]);
        if (clienteCheck.rows.length === 0) {
            return res.status(404).json({ error: 'Cliente não encontrado' });
        }
        
        const cliente = clienteCheck.rows[0];
        
        // Buscar dívidas pendentes
        const dividas = await db.query(`
            SELECT id, total FROM vendas 
            WHERE cliente_id = $1 AND is_fiado = true AND pago = false
        `, [clienteId]);
        
        if (dividas.rows.length === 0) {
            return res.json({ 
                success: true, 
                message: `Cliente "${cliente.nome}" não possui dívidas pendentes`,
                cancelled: 0
            });
        }
        
        const totalCancelado = dividas.rows.reduce((sum, d) => sum + parseFloat(d.total), 0);
        
        // Iniciar transação
        const client = await db.pool.connect();
        try {
            await client.query('BEGIN');
            
            // Excluir itens das vendas primeiro
            const vendaIds = dividas.rows.map(d => d.id);
            if (vendaIds.length > 0) {
                // Vendas que já tiveram pagamento parcial: mantém o que foi recebido e zera o saldo
                await client.query(`
                    UPDATE vendas SET total = 0, pago = true, data_pagamento = CURRENT_TIMESTAMP
                     WHERE id = ANY($1) AND EXISTS (SELECT 1 FROM pagamentos_fiado pf WHERE pf.venda_id = vendas.id)`,
                    [vendaIds]);
                const semPagamento = `id = ANY($1) AND pago = false`;
                await client.query(
                    `DELETE FROM itens_venda WHERE venda_id IN (SELECT id FROM vendas WHERE ${semPagamento})`, 
                    [vendaIds]
                );
                
                // Excluir as vendas
                await client.query(`DELETE FROM vendas WHERE ${semPagamento}`, [vendaIds]);
            }
            
            await client.query('COMMIT');
            
            // Limpar cache após cancelamento
            cache.clear();
            
            console.log(`✅ Dívidas canceladas: ${cliente.nome} - Total: R$ ${totalCancelado.toFixed(2)} (${dividas.rows.length} vendas)`);
            res.json({ 
                success: true, 
                message: `Todas as dívidas de "${cliente.nome}" foram canceladas`,
                cliente: cliente,
                cancelled: dividas.rows.length,
                totalCancelado: totalCancelado
            });
            
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
        
    } catch (error) {
        console.error('Erro ao cancelar dívidas:', error);
        res.status(500).json({ error: 'Erro ao cancelar dívidas do cliente' });
    }
});

// Rotas financeiras: relatório, despesas, despesas fixas, cancelar venda
registerFinanceRoutes(app, db, cache);
// Comandas (conta aberta do dia)
registerComandasRoutes(app, db, cache);
// Notificações e insights
registerNotificacoesRoutes(app, db);

// Health check endpoint
app.get('/api/health', (req, res) => {
    res.json({ 
        status: 'ok', 
        timestamp: new Date().toISOString(),
        cache_size: cache.size
    });
});

// Servir frontend para rotas não encontradas (SPA)
app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// Error handler global
app.use((error, req, res, next) => {
    console.error('❌ Erro não tratado:', error);
    res.status(500).json({ 
        error: 'Erro interno do servidor',
        message: process.env.NODE_ENV === 'development' ? error.message : 'Erro interno'
    });
});

// Iniciar servidor
app.listen(PORT, async () => {
    console.log('🌐 Servidor Node.js iniciado!');
    console.log(`📱 Acesse pelo celular: http://SEU_IP:${PORT}`);
    console.log(`💻 Acesse pelo PC: http://localhost:${PORT}`);
    console.log('🔗 Para descobrir seu IP, execute: ipconfig');
    console.log('⚡ Pressione Ctrl+C para parar o servidor');
    console.log(`🚀 Ambiente: ${process.env.NODE_ENV || 'development'}`);
    
    // Verificar e criar tabelas necessárias
    await ensureTablesExist();
});

// Limpeza periódica do cache (a cada 10 minutos)
setInterval(() => {
    const now = Date.now();
    for (const [key, value] of cache.entries()) {
        if (now - value.timestamp > CACHE_TTL) {
            cache.delete(key);
        }
    }
    console.log(`🧹 Cache limpo. Itens restantes: ${cache.size}`);
}, 10 * 60 * 1000);

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('\n🛑 Parando servidor...');
    cache.clear();
    await db.close();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    console.log('\n🛑 Recebido SIGTERM, parando servidor...');
    cache.clear();
    await db.close();
    process.exit(0);
});