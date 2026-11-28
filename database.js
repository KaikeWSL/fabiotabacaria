import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;

// Conexão com o PostgreSQL (Neon / Render).
// Se você já tem o seu próprio database.js no servidor, pode manter o seu:
// o server.js só usa connect(), query(), getClient(), pool e close().
class Database {
    constructor() {
        const connectionString = process.env.DATABASE_URL;
        const useSSL = connectionString && !/localhost|127\.0\.0\.1/.test(connectionString);

        this.pool = new Pool({
            connectionString,
            ssl: useSSL ? { rejectUnauthorized: false } : false,
            max: 10,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 10000
        });

        this.pool.on('error', (err) => {
            console.error('❌ Erro inesperado no pool do banco:', err.message);
        });
    }

    async connect() {
        const client = await this.pool.connect();
        client.release();
        return true;
    }

    async query(text, params) {
        return this.pool.query(text, params);
    }

    async getClient() {
        return this.pool.connect();
    }

    async close() {
        await this.pool.end();
    }
}

export default Database;
