import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, createDecipheriv } from 'node:crypto';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';

const sqlitePath = process.env.EVENTPASS_SQLITE_PATH;
const dataDir = process.env.EVENTPASS_DATA_DIR;
const databaseUrl = process.env.DATABASE_URL;
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseSecret = process.env.SUPABASE_SECRET_KEY;
const qrKey = Buffer.from(process.env.EVENTPASS_QR_KEY || '', 'base64');
if (!sqlitePath || !dataDir || !databaseUrl || !supabaseUrl || !supabaseSecret || qrKey.length !== 32) {
  throw new Error('Define las rutas SQLite, DATABASE_URL, SUPABASE_URL, SUPABASE_SECRET_KEY y la clave QR original válida.');
}
if (!existsSync(sqlitePath)) throw new Error('No se encontró la base SQLite indicada.');

const sqlite = new DatabaseSync(resolve(sqlitePath), { readOnly: true });
const { Pool } = pg;
const pool = new Pool({ connectionString: databaseUrl, max: 1, ssl: { rejectUnauthorized: true } });
const storage = createClient(supabaseUrl, supabaseSecret, { auth: { persistSession: false, autoRefreshToken: false } });
const tables = ['users','events','tickets','scans','audit','contacts'];
const completedEvents = [];

try {
  const source = Object.fromEntries(tables.map(table => [table, sqlite.prepare(`SELECT * FROM ${table}`).all()]));
  for (const ticket of source.tickets) {
    if (!ticket.token_cipher) continue;
    try {
      const [ivText, tagText, encryptedText] = ticket.token_cipher.split('.');
      const decipher = createDecipheriv('aes-256-gcm', qrKey, Buffer.from(ivText, 'base64url'));
      decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
      const token = Buffer.concat([decipher.update(Buffer.from(encryptedText, 'base64url')), decipher.final()]).toString('utf8');
      if (createHash('sha256').update(token).digest('hex') !== ticket.token) throw new Error('hash no coincide');
    } catch {
      throw new Error('La clave QR no corresponde a esta base local; se canceló antes de cargar flyers o datos.');
    }
  }
  for (const table of tables) {
    const count = await pool.query(`SELECT count(*)::integer AS count FROM public.${table}`);
    if (count.rows[0].count !== 0) throw new Error(`La tabla ${table} ya tiene datos; no se importó ni reemplazó nada.`);
  }
  for (const event of source.events) {
    if (!event.flyer_path) continue;
    const filename = event.flyer_path.split('/').pop();
    if (!/^[a-f0-9-]{36}\.(jpg|png|webp)$/.test(filename)) throw new Error(`Ruta de flyer inválida para el evento ${event.id}.`);
    const localPath = join(resolve(dataDir), 'event-flyers', filename);
    if (!existsSync(localPath)) throw new Error(`Falta el flyer local ${filename}; se canceló antes de importar las tablas.`);
    const bytes = readFileSync(localPath);
    const mime = filename.endsWith('.jpg') ? 'image/jpeg' : filename.endsWith('.png') ? 'image/png' : 'image/webp';
    const { error } = await storage.storage.from('event-flyers').upload(filename, bytes, { contentType: mime, upsert: true });
    if (error) throw error;
    event.flyer_path = storage.storage.from('event-flyers').getPublicUrl(filename).data.publicUrl;
    completedEvents.push(filename);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const table of tables) {
      const count = await client.query(`SELECT count(*)::integer AS count FROM public.${table}`);
      if (count.rows[0].count !== 0) throw new Error(`La tabla ${table} ya tiene datos; no se sobrescribió nada.`);
    }
    for (const table of tables) {
      const rows = source[table];
      if (!rows.length) continue;
      const columns = Object.keys(rows[0]);
      for (const row of rows) {
        const values = columns.map(column => row[column]);
        const placeholders = values.map((_, index) => `$${index + 1}`).join(',');
        await client.query(`INSERT INTO public.${table} (${columns.map(column => `"${column}"`).join(',')}) VALUES (${placeholders})`, values);
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  console.log(JSON.stringify({ imported: Object.fromEntries(tables.map(table => [table, source[table].length])), flyers: completedEvents.length, sessions: 'No migradas; cada usuario debe volver a iniciar sesión.' }));
} finally {
  sqlite.close();
  await pool.end();
}
