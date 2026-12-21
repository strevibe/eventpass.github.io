import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes, createHash, createCipheriv, createDecipheriv, scryptSync, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';

const root = dirname(fileURLToPath(import.meta.url));
const { Pool, types } = pg;
types.setTypeParser(20, value => Number(value));
const dbContext = new AsyncLocalStorage();
const databaseUrl = process.env.DATABASE_URL;
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseSecret = process.env.SUPABASE_SECRET_KEY;
const keyValue = process.env.EVENTPASS_QR_KEY || '';
const qrKey = Buffer.from(keyValue, 'base64');
if (!databaseUrl || !supabaseUrl || !supabaseSecret || qrKey.length !== 32) {
 throw new Error('Falta configurar DATABASE_URL, SUPABASE_URL, SUPABASE_SECRET_KEY o EVENTPASS_QR_KEY en el alojamiento.');
}
const poolConnection = new URL(databaseUrl);
poolConnection.searchParams.delete('sslmode');
poolConnection.searchParams.delete('sslrootcert');
const pool = new Pool({
 connectionString: poolConnection.toString(),
 max: 4,
 ssl: { ca: readFileSync(join(root, 'supabase', 'prod-ca-2021.crt'), 'utf8'), rejectUnauthorized: true }
});
const storage = createClient(supabaseUrl, supabaseSecret, { auth: { persistSession: false, autoRefreshToken: false } });
const loginAttempts = new Map();
function pgSql(sql) {
 let parameter = 0;
 let text = sql.replace(/\s+COLLATE NOCASE\b/gi, '').replace(/\?/g, () => `$${++parameter}`);
 if (/^\s*INSERT OR IGNORE INTO contacts\b/i.test(sql)) text = text.replace(/^\s*INSERT OR IGNORE INTO/i, 'INSERT INTO') + ' ON CONFLICT (phone_normalized) DO NOTHING';
 else text = text.replace(/^\s*INSERT OR IGNORE INTO/i, 'INSERT INTO');
 return text;
}
const db = {
 prepare(sql) {
  const statement = pgSql(sql);
  return {
   async get(...params) { const result = await (dbContext.getStore()?.client || pool).query(statement, params); return result.rows[0]; },
   async all(...params) { const result = await (dbContext.getStore()?.client || pool).query(statement, params); return result.rows; },
   async run(...params) { const result = await (dbContext.getStore()?.client || pool).query(statement, params); return { changes: result.rowCount || 0 }; }
  };
 },
 async exec(sql) {
  const context = dbContext.getStore();
  const command = String(sql).trim().toUpperCase();
  if (command === 'BEGIN IMMEDIATE' || command === 'BEGIN') {
   if (!context || context.client) throw new Error('Transacción en estado incorrecto.');
   context.client = await pool.connect();
   context.inTransaction = true;
   await context.client.query('BEGIN');
   return;
  }
  if (command === 'COMMIT' || command === 'ROLLBACK') {
   if (!context?.client) throw new Error('No hay una transacción activa.');
   await context.client.query(command);
   context.inTransaction = false;
   return;
  }
  return (context?.client || pool).query(sql);
 },
 async close() { await pool.end(); }
};
await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
function protectToken(token) {
 const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',qrKey,iv);
 const encrypted=Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
 return [iv,cipher.getAuthTag(),encrypted].map(v=>v.toString('base64url')).join('.');
}
function revealToken(value) {
 if (!value) return null;
 const [iv,tag,encrypted]=value.split('.').map(v=>Buffer.from(v,'base64url'));
 const decipher=createDecipheriv('aes-256-gcm',qrKey,iv); decipher.setAuthTag(tag);
 return Buffer.concat([decipher.update(encrypted),decipher.final()]).toString('utf8');
}
function parseCopMinor(value) {
 const raw=String(value??'').trim().replace(/[\s$]/g,'');
 if (!raw) return null;
 let amount;
 if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(raw)) amount=Number(raw.replace(/\./g,'').replace(',','.'));
 else if (/^\d+,\d{1,2}$/.test(raw)) amount=Number(raw.replace(',','.'));
 else if (/^\d+\.\d{1,2}$/.test(raw)) amount=Number(raw);
 else if (/^\d+$/.test(raw)) amount=Number(raw);
 else return null;
 const minor=Math.round(amount*100);
 return Number.isSafeInteger(minor)&&minor>=0?minor:null;
}
function normalizePhone(value) {
 let digits=String(value??'').replace(/\D/g,'');
 if(digits.startsWith('00'))digits=digits.slice(2);
 if(digits.length===12&&digits.startsWith('57'))digits=digits.slice(2);
 return digits.length>=7?digits:null;
}
async function eventContactCandidates(eventId) {
 const rows = await db.prepare(`SELECT attendee,phone FROM tickets WHERE event_id=? AND NOT(status='void' AND coalesce(void_reason,'deleted')='deleted')`).all(eventId);
 return rows.map(t=>({...t,phone_normalized:normalizePhone(t.phone)}));
}
async function contactImportPreview(candidates) {
 const existing=new Set((await db.prepare('SELECT phone_normalized FROM contacts').all()).map(c=>c.phone_normalized));
 const seen=new Set();let newContacts=0,alreadyRegistered=0,duplicateInEvent=0,withoutPhone=0,invalidPhone=0;
 for(const person of candidates){if(!String(person.phone||'').trim()){withoutPhone++;continue}const key=person.phone_normalized;if(!key){invalidPhone++;continue}if(seen.has(key)){duplicateInEvent++;continue}seen.add(key);if(existing.has(key))alreadyRegistered++;else newContacts++}
 return {people:candidates.length,new_contacts:newContacts,already_registered:alreadyRegistered,duplicate_in_event:duplicateInEvent,without_phone:withoutPhone,invalid_phone:invalidPhone};
}

const html = readFileSync(join(root, 'public', 'index.html'));
const mime = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png' };
const send = (res, status, body) => { res.writeHead(status, { 'content-type':'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
const audit = async (action, entityId, details='') => db.prepare('INSERT INTO audit VALUES (?, ?, ?, ?, ?)').run(randomUUID(), action, entityId, details, new Date().toISOString());
const hashPassword = (password,salt) => scryptSync(password,salt,64).toString('hex');
// Additive, idempotent schema changes for promoter attribution; existing event and ticket data stay intact.
await db.prepare("ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS promoter_code text NOT NULL DEFAULT ''").run();
await db.exec(`CREATE TABLE IF NOT EXISTS public.promoters (
 id text PRIMARY KEY,
 event_id text NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
 name text NOT NULL,
 code text NOT NULL UNIQUE,
 created_at text NOT NULL
);`);
await db.exec('CREATE INDEX IF NOT EXISTS promoters_event_idx ON public.promoters (event_id, name);');
async function sessionUser(req) {
 const cookies=Object.fromEntries(String(req.headers.cookie||'').split(';').map(part=>part.trim().split('=').map(decodeURIComponent)).filter(pair=>pair.length===2));
 const token=cookies.eventpass_session;if(!token)return null;
 const tokenHash=createHash('sha256').update(token).digest('hex'),session=await db.prepare('SELECT user_id,expires_at,admin_origin FROM sessions WHERE token_hash=?').get(tokenHash);req.sessionTokenHash=tokenHash;req.adminOrigin=session?.admin_origin||null;
 if(!session||session.expires_at<Date.now()){await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash);return null}
 const user=await db.prepare('SELECT id,username,display_name,role,active FROM users WHERE id=?').get(session.user_id);
 if(!user||!user.active){await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash);return null}
 return user;
}
async function setSession(res,userId,adminOrigin=null) {
 const token=randomBytes(32).toString('base64url'),tokenHash=createHash('sha256').update(token).digest('hex');
 await db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,admin_origin) VALUES(?,?,?,?)').run(tokenHash,userId,Date.now()+8*60*60*1000,adminOrigin);
 res.setHeader('Set-Cookie',`eventpass_session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800`);
}
async function clearUserSessions(userId){await db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId)}
function scanTicketSummary(ticket){if(!ticket)return null;const {token,token_cipher,phone,price_minor,promoter,...summary}=ticket;return summary}
async function body(req) {
 let raw = ''; for await (const chunk of req) raw += chunk;
 if (raw.length > 8_000_000) throw new Error('El archivo supera el máximo permitido. Usa una imagen menor de 5 MB.');
 return raw ? JSON.parse(raw) : {};
}

const server = createServer((req, res) => dbContext.run({ client:null, inTransaction:false }, async () => {
 const context = dbContext.getStore();
 const url = new URL(req.url, 'http://localhost');
 try {
  if (req.method==='GET'&&url.pathname==='/api/auth/state') {
   const user=await sessionUser(req),setupRequired=(await db.prepare('SELECT count(*) n FROM users').get()).n===0;
   const admin=req.adminOrigin?await db.prepare('SELECT display_name FROM users WHERE id=? AND active=1').get(req.adminOrigin):null;
   return send(res,200,{setupRequired,bootstrapSecretRequired:setupRequired,user:user?{id:user.id,username:user.username,name:user.display_name,role:user.role,impersonated:!!admin,adminName:admin?.display_name||null}:null});
  }
  if (req.method==='POST'&&url.pathname==='/api/auth/setup') {
   if((await db.prepare('SELECT count(*) n FROM users').get()).n!==0)return send(res,409,{error:'La configuración inicial ya fue completada.'});
   const b=await body(req),username=String(b.username||'').trim().toLowerCase(),name=String(b.name||'').trim(),password=String(b.password||'');
    const bootstrapSecret=process.env.BOOTSTRAP_SECRET||'';
    const submittedSecret=String(b.bootstrap_secret||'');
    if(!bootstrapSecret||submittedSecret.length!==bootstrapSecret.length||!timingSafeEqual(Buffer.from(submittedSecret),Buffer.from(bootstrapSecret)))return send(res,403,{error:'La clave de apertura no es válida.'});
   if(!/^[a-z0-9._-]{3,32}$/.test(username))return send(res,400,{error:'El usuario debe tener entre 3 y 32 caracteres: letras, números, punto, guion o guion bajo.'});
   if(name.length<2||name.length>80)return send(res,400,{error:'Escribe un nombre de entre 2 y 80 caracteres.'});
   if(password.length<10)return send(res,400,{error:'La contraseña debe tener al menos 10 caracteres.'});
   const id=randomUUID(),salt=randomBytes(16).toString('hex');
   await db.prepare('INSERT INTO users(id,username,display_name,password_hash,password_salt,role,active,created_at) VALUES(?,?,?,?,?,?,1,?)').run(id,username,name,hashPassword(password,salt),salt,'admin',new Date().toISOString());
   await audit('user.initial_admin_created',id,username);await setSession(res,id);return send(res,201,{created:true});
  }
  if (req.method==='POST'&&url.pathname==='/api/auth/login') {
   const b=await body(req),username=String(b.username||'').trim().toLowerCase(),password=String(b.password||''),user=await db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(username);
   const loginKey=req.socket.remoteAddress||'unknown';const attempts=(loginAttempts.get(loginKey)||[]).filter(t=>Date.now()-t<15*60*1000);
   if(attempts.length>=8)return send(res,429,{error:'Demasiados intentos. Espera 15 minutos e inténtalo otra vez.'});
   const salt=user?.password_salt||'eventpass-invalid-user-salt',candidate=Buffer.from(hashPassword(password,salt),'hex'),expected=Buffer.from(user?.password_hash||'00'.repeat(64),'hex');
   if(!user||!user.active||candidate.length!==expected.length||!timingSafeEqual(candidate,expected)){attempts.push(Date.now());loginAttempts.set(loginKey,attempts);return send(res,401,{error:'Usuario o contraseña incorrectos.'});}
   loginAttempts.delete(loginKey);
   await setSession(res,user.id);await audit('user.login',user.id,username);return send(res,200,{loggedIn:true});
  }
  if (req.method==='POST'&&url.pathname==='/api/auth/logout') {
   await sessionUser(req);if(req.sessionTokenHash)await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(req.sessionTokenHash);res.setHeader('Set-Cookie','eventpass_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0');return send(res,200,{loggedOut:true});
  }
  if (req.method==='POST'&&url.pathname==='/api/auth/return-admin') {
   const user=await sessionUser(req),adminId=req.adminOrigin;await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(req.sessionTokenHash||'');
   const admin=adminId?await db.prepare("SELECT id FROM users WHERE id=? AND role='admin' AND active=1").get(adminId):null;
    if(!user||!admin){res.setHeader('Set-Cookie','eventpass_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0');return send(res,403,{error:'No hay una sesión de administrador activa para volver.'})}
   await setSession(res,admin.id);await audit('user.impersonation_ended',user.id,`admin=${admin.id}`);return send(res,200,{returned:true});
  }
  req.user=await sessionUser(req);
  if(url.pathname.startsWith('/api/')&&!req.user)return send(res,401,{error:'Inicia sesión para continuar.'});
  const role=req.user?.role;
  if (req.method === 'GET' && url.pathname === '/api/summary') {
   if(!['admin','organizer'].includes(role))return send(res,403,{error:'Tu perfil no tiene acceso al resumen general.'});
   const row = await db.prepare(`SELECT (SELECT count(*) FROM events WHERE deleted_at IS NULL) events,
    (SELECT count(*) FROM tickets t JOIN events e ON e.id=t.event_id WHERE e.deleted_at IS NULL AND (t.status!='void' OR t.void_reason='event_finalized')) tickets,
    (SELECT count(*) FROM tickets t JOIN events e ON e.id=t.event_id WHERE e.deleted_at IS NULL AND t.status='valid') pending,
    (SELECT count(*) FROM tickets t JOIN events e ON e.id=t.event_id WHERE e.deleted_at IS NULL AND t.status='used') used,
    (SELECT coalesce(sum(t.price_minor),0) FROM tickets t JOIN events e ON e.id=t.event_id WHERE e.deleted_at IS NULL AND t.status!='void') revenue`).get();
   return send(res, 200, { ...row, revenue: row.revenue / 100 });
  }
  if (req.method === 'GET' && url.pathname === '/api/analytics') {
   if(!['admin','organizer'].includes(role))return send(res,403,{error:'Tu perfil no tiene acceso a análisis y finanzas.'});
   const events=await db.prepare(`SELECT e.id,e.name,e.starts_at,e.status,
    sum(CASE WHEN t.id IS NOT NULL AND (t.status!='void' OR t.void_reason='event_finalized') THEN 1 ELSE 0 END) issued_count,
    sum(CASE WHEN t.ticket_kind='sale' AND (t.status!='void' OR t.void_reason='event_finalized') THEN 1 ELSE 0 END) sales_count,
    sum(CASE WHEN t.ticket_kind='courtesy' AND (t.status!='void' OR t.void_reason='event_finalized') THEN 1 ELSE 0 END) courtesy_count,
    sum(CASE WHEN t.status='used' THEN 1 ELSE 0 END) attended_count,
    sum(CASE WHEN t.status='valid' THEN 1 ELSE 0 END) pending_count,
    sum(CASE WHEN t.status='void' AND t.void_reason='event_finalized' THEN 1 ELSE 0 END) absent_count,
    coalesce(sum(CASE WHEN t.ticket_kind='sale' AND (t.status!='void' OR t.void_reason='event_finalized') THEN t.price_minor ELSE 0 END),0) revenue_minor,
    coalesce(sum(CASE WHEN t.ticket_kind='sale' AND t.status='used' THEN t.price_minor ELSE 0 END),0) attended_revenue_minor
    FROM events e LEFT JOIN tickets t ON t.event_id=e.id WHERE e.deleted_at IS NULL GROUP BY e.id ORDER BY e.starts_at DESC`).all();
   const data=events.map(e=>Object.fromEntries(Object.entries(e).map(([key,value])=>[key,['issued_count','sales_count','courtesy_count','attended_count','pending_count','absent_count','revenue_minor','attended_revenue_minor'].includes(key)?Number(value||0):value])));
   const total=key=>data.reduce((sum,e)=>sum+e[key],0);
   const issued=total('issued_count'),attended=total('attended_count'),absent=total('absent_count'),closed=data.filter(e=>e.status==='finalized'),closedIssued=closed.reduce((sum,e)=>sum+e.issued_count,0),closedAttended=closed.reduce((sum,e)=>sum+e.attended_count,0);
   return send(res,200,{event_count:data.length,active_event_count:data.filter(e=>e.status!=='finalized').length,finalized_event_count:closed.length,issued_count:issued,sales_count:total('sales_count'),courtesy_count:total('courtesy_count'),attended_count:attended,pending_count:total('pending_count'),absent_count:absent,attendance_rate:closedIssued?Math.round(closedAttended*100/closedIssued):null,attendance_sample_count:closedIssued,revenue_minor:total('revenue_minor'),attended_revenue_minor:total('attended_revenue_minor'),events:data});
  }
  if (req.method === 'GET' && url.pathname === '/api/session') {
   const admin=req.adminOrigin?await db.prepare('SELECT display_name FROM users WHERE id=? AND active=1').get(req.adminOrigin):null;
   return send(res, 200, { ...req.user, name:req.user.display_name,impersonated:!!admin,adminName:admin?.display_name||null });
  }
  if (req.method === 'GET' && url.pathname === '/api/contacts') {
   if (!['admin','organizer'].includes(role)) return send(res,403,{error:'Tu perfil no tiene acceso a la base de datos de contactos.'});
   return send(res,200,await db.prepare('SELECT id,name,phone,source_event_name,created_at FROM contacts ORDER BY created_at DESC,name COLLATE NOCASE').all());
  }
  if (url.pathname==='/api/users'&&req.method==='GET') {
   if(role!=='admin')return send(res,403,{error:'Solo el administrador puede gestionar usuarios.'});
   return send(res,200,await db.prepare('SELECT id,username,display_name name,role,active,created_at FROM users ORDER BY created_at').all());
  }
  if (url.pathname==='/api/users'&&req.method==='POST') {
   if(role!=='admin')return send(res,403,{error:'Solo el administrador puede crear usuarios.'});
   const b=await body(req),username=String(b.username||'').trim().toLowerCase(),name=String(b.name||'').trim(),password=String(b.password||''),allowed=['admin','organizer','ticket_manager','box_office'];
   if(!/^[a-z0-9._-]{3,32}$/.test(username))return send(res,400,{error:'El usuario debe tener entre 3 y 32 caracteres: letras, números, punto, guion o guion bajo.'});
   if(name.length<2||name.length>80)return send(res,400,{error:'Escribe el nombre de la persona.'});
   if(password.length<10)return send(res,400,{error:'La contraseña debe tener al menos 10 caracteres.'});
   if(!allowed.includes(b.role))return send(res,400,{error:'Selecciona un perfil válido.'});
   if(await db.prepare('SELECT 1 FROM users WHERE username=?').get(username))return send(res,409,{error:'Ese nombre de usuario ya está ocupado.'});
   const id=randomUUID(),salt=randomBytes(16).toString('hex');await db.prepare('INSERT INTO users(id,username,display_name,password_hash,password_salt,role,active,created_at) VALUES(?,?,?,?,?,?,1,?)').run(id,username,name,hashPassword(password,salt),salt,b.role,new Date().toISOString());await audit('user.created',id,`username=${username}; role=${b.role}`);return send(res,201,{id});
  }
  if(url.pathname.startsWith('/api/users/')&&url.pathname.endsWith('/switch')&&req.method==='POST'){
   if(role!=='admin'||req.adminOrigin)return send(res,403,{error:'Solo puedes cambiar de usuario desde tu propia sesión de administrador.'});
   const id=decodeURIComponent(url.pathname.slice('/api/users/'.length,-'/switch'.length)),target=await db.prepare('SELECT id,username,role,active FROM users WHERE id=?').get(id);
   if(!target||!target.active)return send(res,404,{error:'La cuenta no existe o está desactivada.'});
   if(id===req.user.id)return send(res,409,{error:'Ya tienes abierta esta cuenta.'});
   await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(req.sessionTokenHash);
   await setSession(res,target.id,req.user.id);await audit('user.impersonation_started',target.id,`admin=${req.user.id}; role=${target.role}`);return send(res,200,{switched:true,role:target.role});
  }
  if(url.pathname.startsWith('/api/users/')&&url.pathname.endsWith('/temporary-password')&&req.method==='POST'){
   if(role!=='admin')return send(res,403,{error:'Solo el administrador puede restablecer contraseñas.'});
   const id=decodeURIComponent(url.pathname.slice('/api/users/'.length,-'/temporary-password'.length)),target=await db.prepare('SELECT id,username FROM users WHERE id=?').get(id);
   if(!target)return send(res,404,{error:'No se encontró la cuenta.'});
   if(id===req.user.id)return send(res,409,{error:'Usa cerrar sesión para cambiar la contraseña de tu propia cuenta.'});
   const temporaryPassword=randomBytes(18).toString('base64url'),salt=randomBytes(16).toString('hex');await db.prepare('UPDATE users SET password_hash=?,password_salt=? WHERE id=?').run(hashPassword(temporaryPassword,salt),salt,id);await clearUserSessions(id);await audit('user.password_reset',id,`username=${target.username}; by=${req.user.id}`);return send(res,200,{username:target.username,temporary_password:temporaryPassword});
  }
  if (url.pathname.startsWith('/api/users/')&&req.method==='PATCH') {
   if(role!=='admin')return send(res,403,{error:'Solo el administrador puede gestionar usuarios.'});
   const id=decodeURIComponent(url.pathname.slice('/api/users/'.length)),target=await db.prepare('SELECT * FROM users WHERE id=?').get(id);if(!target)return send(res,404,{error:'No se encontró la cuenta.'});
   const b=await body(req),allowed=['admin','organizer','ticket_manager','box_office'];
   if(b.role!==undefined&&!allowed.includes(b.role))return send(res,400,{error:'Selecciona un perfil válido.'});
   if(b.name!==undefined&&(String(b.name).trim().length<2||String(b.name).trim().length>80))return send(res,400,{error:'Escribe un nombre válido.'});
   if(b.password!==undefined&&String(b.password).length<10)return send(res,400,{error:'La nueva contraseña debe tener al menos 10 caracteres.'});
   const nextRole=b.role||target.role,nextActive=b.active===undefined?target.active:(b.active?1:0);
   if(target.role==='admin'&&(nextRole!=='admin'||!nextActive)&&(await db.prepare("SELECT count(*) n FROM users WHERE role='admin' AND active=1").get()).n<=1)return send(res,409,{error:'Debe quedar al menos una cuenta administradora activa.'});
   if(id===req.user.id&&!nextActive)return send(res,409,{error:'No puedes desactivar la cuenta con la que tienes la sesión abierta.'});
   if(b.password!==undefined){const salt=randomBytes(16).toString('hex');await db.prepare('UPDATE users SET password_hash=?,password_salt=? WHERE id=?').run(hashPassword(String(b.password),salt),salt,id);await clearUserSessions(id)}
   await db.prepare('UPDATE users SET role=?,active=?,display_name=? WHERE id=?').run(nextRole,nextActive,b.name===undefined?target.display_name:String(b.name).trim(),id);
   if(!nextActive||nextRole!==target.role)await clearUserSessions(id);await audit('user.updated',id,`role=${nextRole}; active=${nextActive}`);return send(res,200,{updated:true});
  }
  if (url.pathname.startsWith('/api/users/')&&req.method==='DELETE'){
   if(role!=='admin')return send(res,403,{error:'Solo el administrador puede borrar usuarios.'});
   const id=decodeURIComponent(url.pathname.slice('/api/users/'.length)),target=await db.prepare('SELECT id,username,display_name,role,active FROM users WHERE id=?').get(id);
   if(!target)return send(res,404,{error:'No se encontró la cuenta.'});
   if(id===req.user.id)return send(res,409,{error:'No puedes borrar la cuenta con la que tienes la sesión abierta.'});
   if(target.role==='admin'&&target.active&&(await db.prepare("SELECT count(*) n FROM users WHERE role='admin' AND active=1").get()).n<=1)return send(res,409,{error:'No puedes borrar la última cuenta administradora activa.'});
   await db.exec('BEGIN IMMEDIATE');
   try{const current=await db.prepare('SELECT id,username,display_name,role,active FROM users WHERE id=?').get(id);if(!current){await db.exec('ROLLBACK');return send(res,404,{error:'No se encontró la cuenta.'})}if(current.role==='admin'&&current.active&&(await db.prepare("SELECT count(*) n FROM users WHERE role='admin' AND active=1").get()).n<=1){await db.exec('ROLLBACK');return send(res,409,{error:'No puedes borrar la última cuenta administradora activa.'})}await clearUserSessions(id);await audit('user.deleted',id,`username=${current.username}; name=${current.display_name}; role=${current.role}; by=${req.user.id}`);await db.prepare('DELETE FROM users WHERE id=?').run(id);await db.exec('COMMIT');return send(res,200,{deleted:true})}catch(err){await db.exec('ROLLBACK');throw err}
  }
  if (req.method==='GET'&&url.pathname==='/api/scan-events') {
   if(!['admin','organizer','ticket_manager','box_office'].includes(role))return send(res,403,{error:'Tu perfil no puede consultar eventos.'});
   return send(res,200,await db.prepare("SELECT id,name,status FROM events WHERE deleted_at IS NULL AND status!='finalized' ORDER BY starts_at DESC").all());
  }
  if (req.method === 'GET' && url.pathname === '/api/events') {
   if(!['admin','organizer','ticket_manager'].includes(role))return send(res,403,{error:'Tu perfil solo puede consultar la lista de eventos para escanear.'});
   return send(res, 200, await db.prepare(`SELECT e.*,(SELECT count(*) FROM tickets t WHERE t.event_id=e.id AND (t.status!='void' OR t.void_reason='event_finalized')) ticket_count,(SELECT count(*) FROM tickets t WHERE t.event_id=e.id) ticket_record_count FROM events e WHERE e.deleted_at IS NULL ORDER BY starts_at DESC`).all());
  }
  const promoterMatch=url.pathname.match(/^\/api\/events\/([^/]+)\/promoters$/);
  if(promoterMatch){
   const eventId=decodeURIComponent(promoterMatch[1]);
   if(!['admin','organizer','ticket_manager'].includes(role))return send(res,403,{error:'Tu perfil no puede consultar promotores.'});
   const event=await db.prepare('SELECT id,status FROM events WHERE id=? AND deleted_at IS NULL').get(eventId);
   if(!event)return send(res,404,{error:'No se encontró el evento.'});
   if(req.method==='GET')return send(res,200,await db.prepare('SELECT id,name,code,created_at FROM promoters WHERE event_id=? ORDER BY name').all(eventId));
   if(req.method==='POST'){
    if(!['admin','organizer'].includes(role))return send(res,403,{error:'Solo el administrador o el organizador pueden crear promotores.'});
    if(event.status==='finalized')return send(res,409,{error:'El evento ya finalizó; no puedes agregar promotores.'});
    const b=await body(req),name=String(b.name||'').trim();
    if(name.length<2||name.length>80)return send(res,400,{error:'Escribe un nombre de promotor entre 2 y 80 caracteres.'});
    let code;
    do{code=`EP-${randomBytes(3).toString('hex').toUpperCase()}`}while(await db.prepare('SELECT 1 FROM promoters WHERE code=?').get(code));
    const id=randomUUID(),createdAt=new Date().toISOString();
    await db.prepare('INSERT INTO promoters(id,event_id,name,code,created_at) VALUES(?,?,?,?,?)').run(id,eventId,name,code,createdAt);
    await audit('promoter.created',id,`event=${eventId}; code=${code}`);
    return send(res,201,{id,name,code,created_at:createdAt});
   }
   return send(res,405,{error:'Método no permitido.'});
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/events/') && url.pathname.endsWith('/finalize')) {
   if (!['admin','organizer'].includes(role)) return send(res,403,{error:'Solo el administrador o el organizador pueden finalizar eventos.'});
   const id=decodeURIComponent(url.pathname.slice('/api/events/'.length,-'/finalize'.length));
   const event=await db.prepare('SELECT id,name,status,deleted_at FROM events WHERE id=?').get(id);
   if (!event || event.deleted_at) return send(res,404,{error:'No se encontró el evento.'});
   if (event.status==='finalized') return send(res,200,{finalized:true,alreadyFinalized:true});
   await db.exec('BEGIN IMMEDIATE');
   try {
    const current=await db.prepare('SELECT status FROM events WHERE id=? AND deleted_at IS NULL FOR UPDATE').get(id);
    if (!current) { await db.exec('ROLLBACK'); return send(res,404,{error:'No se encontró el evento.'}); }
    if (current.status==='finalized') { await db.exec('COMMIT'); return send(res,200,{finalized:true,alreadyFinalized:true}); }
    const changed=await db.prepare("UPDATE tickets SET status='void',void_reason='event_finalized' WHERE event_id=? AND status='valid'").run(id);
    const finalizedAt=new Date().toISOString();
    await db.prepare("UPDATE events SET status='finalized',finalized_at=? WHERE id=?").run(finalizedAt,id);
    await audit('event.finalized',id,`cancelled=${changed.changes}`);
    await db.exec('COMMIT');
    return send(res,200,{finalized:true,cancelled:changed.changes,finalized_at:finalizedAt});
   } catch (err) { await db.exec('ROLLBACK'); throw err; }
  }
  if (req.method === 'GET' && url.pathname.startsWith('/api/events/') && url.pathname.endsWith('/report')) {
   if(!['admin','organizer'].includes(role))return send(res,403,{error:'Tu perfil no puede consultar el informe de cierre.'});
   const id=decodeURIComponent(url.pathname.slice('/api/events/'.length,-'/report'.length));
   const event=await db.prepare('SELECT id,name,status,finalized_at FROM events WHERE id=? AND deleted_at IS NULL').get(id);
   if (!event) return send(res,404,{error:'No se encontró el evento.'});
   if (event.status!=='finalized') return send(res,409,{error:'El resumen final estará disponible cuando finalices el evento.'});
   const tickets=await db.prepare(`SELECT attendee,phone,category,ticket_kind,price_minor,promoter,status,void_reason,used_at,created_at FROM tickets WHERE event_id=? AND (status='used' OR (status='void' AND void_reason='event_finalized')) ORDER BY CASE WHEN status='used' THEN used_at ELSE created_at END`).all(id);
   const attended=tickets.filter(t=>t.status==='used'),absent=tickets.filter(t=>t.status==='void'&&t.void_reason==='event_finalized');
   const sales=tickets.filter(t=>t.ticket_kind==='sale');
   return send(res,200,{event,issued:tickets.length,attended:attended.length,absent:absent.length,attendance_rate:tickets.length?Math.round(attended.length*100/tickets.length):0,sales:sales.length,courtesies:tickets.length-sales.length,revenue_minor:sales.reduce((n,t)=>n+t.price_minor,0),attended_revenue_minor:attended.filter(t=>t.ticket_kind==='sale').reduce((n,t)=>n+t.price_minor,0),attendees:attended,absentees:absent});
  }
  if (req.method === 'GET' && url.pathname.startsWith('/api/events/') && url.pathname.endsWith('/delete-preview')) {
   if (role!=='admin') return send(res,403,{error:'Solo el administrador puede borrar eventos.'});
   const id=decodeURIComponent(url.pathname.slice('/api/events/'.length,-'/delete-preview'.length));
   const event=await db.prepare('SELECT id,name,status,deleted_at FROM events WHERE id=?').get(id);
   if(!event||event.deleted_at)return send(res,404,{error:'No se encontró el evento.'});
   const records=(await db.prepare('SELECT count(*) count FROM tickets WHERE event_id=?').get(id)).count;
   if(event.status!=='finalized'&&records>0)return send(res,409,{error:'Solo puedes borrar eventos finalizados. Finaliza este evento antes de continuar.'});
   const preview=await contactImportPreview(await eventContactCandidates(id));
   return send(res,200,{event_name:event.name,status:event.status,...preview});
  }
  if (req.method === 'GET' && url.pathname.startsWith('/api/events/')) {
   if(!['admin','organizer','ticket_manager'].includes(role))return send(res,403,{error:'Tu perfil solo puede escanear boletas.'});
   const id = decodeURIComponent(url.pathname.slice('/api/events/'.length));
   const event = await db.prepare(`SELECT e.*,(SELECT count(*) FROM tickets t WHERE t.event_id=e.id AND t.ticket_kind='sale' AND (t.status!='void' OR t.void_reason='event_finalized')) sold_count,
    (SELECT count(*) FROM tickets t WHERE t.event_id=e.id AND t.ticket_kind='courtesy' AND (t.status!='void' OR t.void_reason='event_finalized')) free_count,
    (SELECT count(*) FROM tickets t WHERE t.event_id=e.id AND t.status='used') used_count,
    (SELECT count(*) FROM tickets t WHERE t.event_id=e.id AND t.status='valid') pending_count,
    (SELECT coalesce(sum(t.price_minor),0) FROM tickets t WHERE t.event_id=e.id AND (t.status!='void' OR t.void_reason='event_finalized')) revenue_minor
    FROM events e WHERE e.id=? AND e.deleted_at IS NULL`).get(id);
   if (!event) return send(res,404,{error:'No se encontró el evento.'});
   if(role==='ticket_manager'){const {sold_count,free_count,used_count,pending_count,revenue_minor,...limitedEvent}=event;return send(res,200,limitedEvent)}
   return send(res,200,event);
  }
  if (req.method === 'POST' && url.pathname === '/api/events') {
   if(!['admin','organizer'].includes(role))return send(res,403,{error:'Solo el administrador o el organizador pueden crear eventos.'});
   const b = await body(req); if (!b.name?.trim() || !b.starts_at) return send(res, 400, { error:'Nombre y fecha son obligatorios.' });
   const id = randomUUID(); let flyerPath = null;
   if (b.flyerData) {
    const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(b.flyerData);
    if (!match) return send(res,400,{error:'La imagen debe ser JPG, PNG o WebP.'});
    const bytes = Buffer.from(match[2],'base64');
    if (!bytes.length || bytes.length > 5*1024*1024) return send(res,400,{error:'La imagen debe pesar menos de 5 MB.'});
    const ext = match[1]==='jpeg'?'jpg':match[1];
    const valid = ext==='png'?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):ext==='jpg'?bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff:bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP';
    if (!valid) return send(res,400,{error:'El archivo no parece ser una imagen válida.'});
    const filename = `${id}.${ext}`;
    const uploaded=await storage.storage.from('event-flyers').upload(filename,bytes,{contentType:match[1]==='jpeg'?'image/jpeg':`image/${match[1]}`,upsert:false});
    if(uploaded.error)throw uploaded.error;
    flyerPath=storage.storage.from('event-flyers').getPublicUrl(filename).data.publicUrl;
   }
   await db.prepare('INSERT INTO events(id,name,venue,starts_at,capacity,status,created_at,flyer_path) VALUES(?,?,?,?,?,?,?,?)').run(id,b.name.trim(),b.venue?.trim()||'',b.starts_at,Math.max(0,Number(b.capacity)||0),'published',new Date().toISOString(),flyerPath);
   await audit('event.created', id, b.name.trim()); return send(res, 201, { id });
  }
  if (req.method === 'DELETE' && url.pathname.startsWith('/api/events/')) {
   if (role!=='admin') return send(res,403,{error:'Solo el administrador puede borrar eventos.'});
   const id = decodeURIComponent(url.pathname.slice('/api/events/'.length));
   const event = await db.prepare('SELECT id,name,status,deleted_at FROM events WHERE id=?').get(id);
   if (!event || event.deleted_at) return send(res,404,{error:'No se encontró el evento.'});
   await db.exec('BEGIN IMMEDIATE');
   try {
    const current=await db.prepare('SELECT id,name,status,deleted_at,flyer_path FROM events WHERE id=? FOR UPDATE').get(id);
    if(!current||current.deleted_at){await db.exec('ROLLBACK');return send(res,404,{error:'No se encontró el evento.'})}
    const records=(await db.prepare('SELECT count(*) count FROM tickets WHERE event_id=?').get(id)).count;
    if(current.status!=='finalized'&&records>0){await db.exec('ROLLBACK');return send(res,409,{error:'Solo puedes borrar eventos finalizados. Finaliza este evento antes de continuar.'})}
    const candidates=await eventContactCandidates(id);let contactsAdded=0;
    const insertContact=await db.prepare('INSERT OR IGNORE INTO contacts(id,name,phone,phone_normalized,source_event_id,source_event_name,created_at) VALUES(?,?,?,?,?,?,?)');
    const savedAt=new Date().toISOString();
    for(const person of candidates){if(!person.phone_normalized)continue;contactsAdded+=(await insertContact.run(randomUUID(),person.attendee,person.phone,person.phone_normalized,id,current.name,savedAt)).changes}
    await db.prepare('DELETE FROM scans WHERE ticket_id IN (SELECT id FROM tickets WHERE event_id=?)').run(id);
    await db.prepare('DELETE FROM audit WHERE entity_id=? OR entity_id IN (SELECT id FROM tickets WHERE event_id=?)').run(id,id);
    await db.prepare('DELETE FROM tickets WHERE event_id=?').run(id);
    await db.prepare('DELETE FROM events WHERE id=?').run(id);
    await audit('event.deleted',id,`contacts_added=${contactsAdded}`);
    await db.exec('COMMIT');
    const flyerName=current.flyer_path?.split('/').pop();
    if(flyerName&&/^[a-f0-9-]{36}\.(jpg|png|webp)$/.test(flyerName))await storage.storage.from('event-flyers').remove([flyerName]);
    return send(res,200,{deleted:true,contacts_added:contactsAdded});
   } catch (e) { await db.exec('ROLLBACK'); throw e; }
  }
  if (req.method === 'GET' && url.pathname === '/api/tickets') {
   if(!['admin','organizer','ticket_manager'].includes(role))return send(res,403,{error:'Tu perfil solo puede escanear boletas.'});
   const eventId = url.searchParams.get('event');
   if(role==='ticket_manager'&&!eventId)return send(res,403,{error:'Selecciona un evento para consultar sus entradas.'});
   const requestedLimit=Math.trunc(Number(url.searchParams.get('limit'))||250),limit=Math.max(1,Math.min(1000,requestedLimit));
   const sql = `SELECT t.*,e.name event_name FROM tickets t JOIN events e ON e.id=t.event_id ${eventId ? 'WHERE e.id=?' : ''} ORDER BY t.created_at DESC LIMIT ${limit}`;
   const rows = eventId ? await db.prepare(sql).all(eventId) : await db.prepare(sql).all();
   return send(res, 200, rows.map(({token_cipher,...t})=>{const data={...t,token:revealToken(token_cipher)};if(role==='ticket_manager'){delete data.phone;delete data.price_minor;delete data.promoter;delete data.promoter_code}return data}));
  }
  if (req.method === 'DELETE' && url.pathname.startsWith('/api/tickets/')) {
   if (role!=='admin') return send(res,403,{error:'Solo el administrador puede eliminar boletas.'});
   const id=decodeURIComponent(url.pathname.slice('/api/tickets/'.length));
   const ticket=await db.prepare('SELECT id,attendee,status FROM tickets WHERE id=?').get(id);
   if (!ticket) return send(res,404,{error:'No se encontró la boleta.'});
   if (ticket.status==='void') return send(res,200,{deleted:true,status:'void'});
   await db.exec('BEGIN IMMEDIATE');
   try {
    const current=await db.prepare('SELECT status FROM tickets WHERE id=? FOR UPDATE').get(id);
    if (!current || current.status==='used') { await db.exec('ROLLBACK'); return send(res,409,{error:'No se puede eliminar: esta boleta ya fue escaneada.'}); }
    if (current.status==='void') { await db.exec('COMMIT'); return send(res,200,{deleted:true,status:'void'}); }
    await db.prepare("UPDATE tickets SET status='void',void_reason='deleted' WHERE id=? AND status='valid'").run(id);
    await audit('ticket.voided',id,`attendee=${ticket.attendee}`);
    await db.exec('COMMIT');
   } catch (err) { await db.exec('ROLLBACK'); throw err; }
   return send(res,200,{deleted:true,status:'void'});
  }
  if (req.method === 'POST' && url.pathname === '/api/tickets/bulk') {
   if(!['admin','organizer','ticket_manager'].includes(role))return send(res,403,{error:'Tu perfil no puede crear boletas.'});
   const b=await body(req),names=Array.isArray(b.names)?b.names.map(n=>String(n||'').trim()).filter(Boolean):[];
   if(!b.event_id)return send(res,400,{error:'Selecciona el evento para emitir las boletas.'});
   if(!names.length)return send(res,400,{error:'Pega al menos un nombre, uno por línea.'});
   if(names.length>100)return send(res,400,{error:'Puedes emitir un máximo de 100 boletas por carga.'});
   if(names.some(n=>n.length>120))return send(res,400,{error:'Cada nombre debe tener máximo 120 caracteres.'});
   const kind=b.entry_kind==='courtesy'?'courtesy':'sale',price=kind==='courtesy'?0:parseCopMinor(b.price);
   if(price===null)return send(res,400,{error:'Escribe un valor válido en pesos. Ejemplo: 20.000.'});
   const promoterCode=String(b.promoter_code||'').trim().toUpperCase();
   const issued=[];
   await db.exec('BEGIN IMMEDIATE');
   try{
    const event=await db.prepare('SELECT * FROM events WHERE id=? AND deleted_at IS NULL FOR UPDATE').get(b.event_id);
    if(!event){await db.exec('ROLLBACK');return send(res,404,{error:'No se encontró el evento.'})}
    if(event.status==='finalized'){await db.exec('ROLLBACK');return send(res,409,{error:'Este evento ya fue finalizado. No se pueden emitir más entradas.'})}
    let promoterName='';
    if(promoterCode){const promoter=await db.prepare('SELECT name FROM promoters WHERE event_id=? AND code=?').get(event.id,promoterCode);if(!promoter){await db.exec('ROLLBACK');return send(res,400,{error:'El código de promotor no existe para este evento.'})}promoterName=promoter.name}
    const count=(await db.prepare("SELECT count(*) n FROM tickets WHERE event_id=? AND status!='void'").get(event.id)).n;
    if(event.capacity&&count+names.length>event.capacity){await db.exec('ROLLBACK');return send(res,409,{error:`Solo quedan ${Math.max(0,event.capacity-count)} cupos disponibles; intentas emitir ${names.length}.`})}
    const insert=db.prepare(`INSERT INTO tickets(id,event_id,attendee,phone,category,price_minor,ticket_kind,promoter,promoter_code,token,token_cipher,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for(const attendee of names){const id=randomUUID(),token=randomBytes(16).toString('hex'),tokenHash=createHash('sha256').update(token).digest(),createdAt=new Date().toISOString();await insert.run(id,event.id,attendee,String(b.phone||'').trim(),String(b.category||'General').trim()||'General',price,kind,promoterName,promoterCode,tokenHash.toString('hex'),protectToken(token),'valid',createdAt);issued.push({id,attendee,token})}
    await audit('ticket.bulk_issued',event.id,`count=${issued.length}; promoter=${promoterCode||'none'}`);
    await db.exec('COMMIT');
   }catch(err){await db.exec('ROLLBACK');throw err}
   return send(res,201,{created:issued.length,tickets:issued});
  }
  if (req.method === 'POST' && url.pathname === '/api/tickets') {
   if(!['admin','organizer','ticket_manager'].includes(role))return send(res,403,{error:'Tu perfil no puede crear boletas.'});
   const b = await body(req);
   if (!b.event_id || !b.attendee?.trim()) return send(res,400,{error:'Evento y nombre del asistente son obligatorios.'});
    await db.exec('BEGIN IMMEDIATE');
    const event = await db.prepare('SELECT * FROM events WHERE id=? AND deleted_at IS NULL FOR UPDATE').get(b.event_id);
   if (!event) return send(res,404,{error:'No se encontró el evento.'});
   if (event.status==='finalized') return send(res,409,{error:'Este evento ya fue finalizado. No se pueden emitir más entradas.'});
   const count = (await db.prepare('SELECT count(*) n FROM tickets WHERE event_id=? AND status != ?').get(event.id,'void')).n;
   if (event.capacity && count >= event.capacity) return send(res,409,{error:'El evento alcanzó su capacidad.'});
   const kind=b.entry_kind==='courtesy'?'courtesy':'sale';
   const parsedPrice=kind==='courtesy'?0:parseCopMinor(b.price);
   if(parsedPrice===null)return send(res,400,{error:'Escribe un valor válido en pesos. Ejemplo: 20.000.'});
   const promoterCode=String(b.promoter_code||'').trim().toUpperCase();
   let promoterName=String(b.promoter||'').trim();
   if(promoterCode){const promoter=await db.prepare('SELECT name FROM promoters WHERE event_id=? AND code=?').get(event.id,promoterCode);if(!promoter)return send(res,400,{error:'El código de promotor no existe para este evento.'});promoterName=promoter.name}
   const id = randomUUID(), token = randomBytes(16).toString('hex'), price = parsedPrice;
   const tokenHash = createHash('sha256').update(token).digest();
   await db.prepare(`INSERT INTO tickets(id,event_id,attendee,phone,category,price_minor,ticket_kind,promoter,promoter_code,token,token_cipher,status,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,event.id,b.attendee.trim(),b.phone?.trim()||'',b.category?.trim()||'General',price,kind,promoterName,promoterCode,tokenHash.toString('hex'),protectToken(token),'valid',new Date().toISOString());
    await audit('ticket.issued',id,`event=${event.id}`); await db.exec('COMMIT'); return send(res,201,{id,token});
  }
  if (req.method === 'POST' && url.pathname === '/api/scan') {
   const b = await body(req), token = String(b.token||'').trim();
   if (!token) return send(res,400,{error:'Escribe o pega el código de la entrada.'});
   if (!b.event_id) return send(res,400,{error:'Selecciona el evento antes de validar el código.'});
   const tokenHash = createHash('sha256').update(token).digest();
   const ticket = await db.prepare(`SELECT t.*,e.name event_name,e.deleted_at,e.status event_status FROM tickets t JOIN events e ON e.id=t.event_id WHERE t.token=?`).get(tokenHash.toString('hex'));
   if (!ticket) { await audit('scan.invalid',null,'token no encontrado'); return send(res,200,{result:'invalid',message:'Código no reconocido.'}); }
   if (ticket.status === 'void') return send(res,200,{result:'void',message:ticket.void_reason==='event_finalized'?'Esta boleta fue cancelada al finalizar el evento. No permite el ingreso.':'Esta boleta fue eliminada o anulada. No permite el ingreso.',ticket:scanTicketSummary(ticket)});
   if (ticket.status === 'used') return send(res,200,{result:'used',message:`Esta boleta ya fue escaneada el ${new Date(ticket.used_at).toLocaleString('es-CO')}.`,ticket:scanTicketSummary(ticket)});
   if (ticket.event_status==='finalized') return send(res,200,{result:'closed',message:'El evento ya fue finalizado. No se permite el ingreso.',ticket:scanTicketSummary(ticket)});
   if (b.event_id!==ticket.event_id) return send(res,200,{result:'wrong_event',message:'Este QR pertenece a otro evento.',ticket:scanTicketSummary(ticket)});
   const scannedAt = new Date().toISOString();
   await db.exec('BEGIN IMMEDIATE');
   try {
    const current = await db.prepare('SELECT t.status,e.status event_status FROM tickets t JOIN events e ON e.id=t.event_id WHERE t.id=? FOR UPDATE OF t').get(ticket.id);
    if (current.event_status==='finalized') { await db.exec('ROLLBACK'); return send(res,200,{result:'closed',message:'El evento ya fue finalizado. No se permite el ingreso.',ticket:scanTicketSummary(ticket)}); }
    if (current.status !== 'valid') { await db.exec('ROLLBACK'); return send(res,200,{result:current.status==='used'?'used':'void',message:'La entrada ya cambió de estado.',ticket:scanTicketSummary(ticket)}); }
    await db.prepare("UPDATE tickets SET status='used',used_at=?,used_by=? WHERE id=?").run(scannedAt,'Este equipo',ticket.id);
    await db.prepare('INSERT INTO scans VALUES(?,?,?,?,?)').run(randomUUID(),ticket.id,'accepted',scannedAt,'Este equipo');
    await audit('ticket.scanned',ticket.id,'accepted'); await db.exec('COMMIT');
   } catch (e) { await db.exec('ROLLBACK'); throw e; }
   return send(res,200,{result:'accepted',message:'Entrada válida. Acceso permitido.',ticket:scanTicketSummary({...ticket,status:'used',used_at:scannedAt})});
  }
  if (req.method === 'GET' && url.pathname === '/api/audit') {if(!['admin','organizer'].includes(role))return send(res,403,{error:'Tu perfil no puede consultar el historial.'});return send(res,200,await db.prepare('SELECT * FROM audit ORDER BY created_at DESC LIMIT 100').all())}
  if (req.method === 'GET' && url.pathname.startsWith('/uploads/')) {
   const filename=decodeURIComponent(url.pathname.slice('/uploads/'.length));
   if (!/^[a-f0-9-]{36}\.(jpg|png|webp)$/.test(filename)) return send(res,404,{error:'Imagen no encontrada.'});
   const downloaded=await storage.storage.from('event-flyers').download(filename);if(downloaded.error||!downloaded.data)return send(res,404,{error:'Imagen no encontrada.'});
   const type=filename.endsWith('.jpg')?'image/jpeg':filename.endsWith('.png')?'image/png':'image/webp';
   res.writeHead(200,{'content-type':type,'cache-control':'public, max-age=86400'});return res.end(Buffer.from(await downloaded.data.arrayBuffer()));
  }
  if (req.method === 'GET') {
   const filePath = resolve(root,'public',url.pathname==='/'?'index.html':`.${url.pathname}`);
   if (filePath.startsWith(join(root,'public')) && existsSync(filePath)) { res.writeHead(200,{'content-type':mime[extname(filePath)]||'application/octet-stream'}); return res.end(readFileSync(filePath)); }
  }
  send(res,404,{error:'Ruta no encontrada.'});
 } catch (e) { send(res,400,{error:e.message||'No se pudo completar la solicitud.'}); }
 finally {
  if(context.client){if(context.inTransaction)try{await context.client.query('ROLLBACK')}catch{}context.client.release()}
 }
}));

const port = Number(process.env.PORT)||4173;
server.listen(port,'0.0.0.0',()=>console.log(`EVENTPASS disponible en el puerto ${port}`));
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{ db.close().finally(()=>server.close(()=>process.exit(0))); });


