/* Rabbani Digital — سرور آنلاین: ورود با OTP، دیتابیس SQLite، پرداخت زرین‌پال
   اجرا:  JWT_SECRET=... ZARINPAL_MERCHANT_ID=... node server.js   (از داخل پوشه server)
   بدون این متغیرها سرور در حالت توسعه/آزمایشی اجرا می‌شود و هشدار چاپ می‌کند. */
const http = require("http");
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = process.env.PORT || 8080;
const JWT_SECRET = process.env.JWT_SECRET || "";
const MERCHANT = process.env.ZARINPAL_MERCHANT_ID || "";
const KAVENEGAR_KEY = process.env.KAVENEGAR_API_KEY || "";
const KAVENEGAR_TEMPLATE = process.env.KAVENEGAR_TEMPLATE || "rabbani";
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`; // در تولید: دامنه واقعی https
/* ===== Barkat API (توکن فقط در بک‌اند; هرگز داخل APK یا پاسخ‌ها قرار نمی‌گیرد) ===== */
const BARKAT_API_BASE = (process.env.BARKAT_API_BASE || "https://pay.babarkat.com").replace(/\/+$/,"");
const BARKAT_API_TOKEN = process.env.BARKAT_API_TOKEN || "";
/* فقط مالک اپ (این شماره) به پنل مدیریت دسترسی دارد — روی سرور اجباری چک می‌شود */
const ADMIN_PHONES = (process.env.ADMIN_PHONES || "09043205853").split(",").map(s=>s.replace(/\D/g,"")).filter(Boolean);
const isAdminPhone = ph => ADMIN_PHONES.includes(String(ph||"").replace(/\D/g,""));
if (!JWT_SECRET) console.warn("⚠️ JWT_SECRET تنظیم نشده — حالت توسعه (فقط برای تست لوکال)");
if (!MERCHANT) console.warn("⚠️ ZARINPAL_MERCHANT_ID تنظیم نشده — پرداخت واقعی فعال نیست، حالت آزمایشی");
if (!KAVENEGAR_KEY) console.warn("⚠️ KAVENEGAR_API_KEY تنظیم نشده — OTP فقط در کنسول/حالت توسعه چاپ می‌شود");
if (!BARKAT_API_TOKEN) console.warn("⚠️ BARKAT_API_TOKEN تنظیم نشده — سرویس‌های بابرکت غیرفعال هستند");

const db = new DatabaseSync(path.join(__dirname, "rabbani.db"));
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, phone TEXT UNIQUE, name TEXT, level TEXT DEFAULT 'سطح پایه', created TEXT);
CREATE TABLE IF NOT EXISTS otps(phone TEXT PRIMARY KEY, code TEXT, expires INTEGER);
CREATE TABLE IF NOT EXISTS transactions(id INTEGER PRIMARY KEY AUTOINCREMENT, user_phone TEXT, title TEXT, amount INTEGER, date TEXT, kind TEXT DEFAULT 'tx');
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY AUTOINCREMENT, user_phone TEXT, amount INTEGER, authority TEXT, ref_id TEXT, status TEXT DEFAULT 'pending', date TEXT);
CREATE TABLE IF NOT EXISTS service_settings(key TEXT PRIMARY KEY, name TEXT, price INTEGER, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS package_prices(net TEXT, pkg_key TEXT, buy INTEGER, sell INTEGER, active INTEGER DEFAULT 1, PRIMARY KEY(net,pkg_key));
INSERT OR IGNORE INTO users(phone,name,level) VALUES('09043205853','مدیر ربانی دیجیتال','سطح طلایی');`);

/* مهاجرت: ستون موجودی اولیه برای محاسبه موجودی واقعی هر کاربر */
if(!db.prepare("PRAGMA table_info(users)").all().some(c=>c.name==="opening")) db.exec("ALTER TABLE users ADD COLUMN opening INTEGER DEFAULT 0");
db.prepare("DELETE FROM users WHERE phone='09123456789'").run();
db.prepare("DELETE FROM transactions WHERE user_phone='09123456789'").run();

/* مهاجرت‌های نسخه آنلاین: نام کاربری/رمز، وضعیت ثبت‌نام، کارت‌ها، فیش‌ها */
function hasCol(t,c){ return db.prepare(`PRAGMA table_info(${t})`).all().some(x=>x.name===c); }
function addCol(t,c,d){ if(!hasCol(t,c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); }
addCol("users","username","TEXT"); addCol("users","pass_hash","TEXT");
addCol("users","status","TEXT DEFAULT 'approved'"); addCol("users","guide","TEXT DEFAULT ''");
addCol("users","ref","TEXT DEFAULT ''"); addCol("users","invite","TEXT DEFAULT ''"); addCol("users","created","TEXT");
addCol("transactions","time","TEXT"); addCol("transactions","status","TEXT DEFAULT 'done'");
addCol("users","pin_hash","TEXT");
db.exec(`CREATE TABLE IF NOT EXISTS cards(id INTEGER PRIMARY KEY AUTOINCREMENT, bank TEXT, holder TEXT, num TEXT, account TEXT, sheba TEXT, image TEXT);
CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, phone TEXT, name TEXT, unit TEXT, amount INTEGER, type TEXT, dest TEXT, image TEXT, date TEXT, time TEXT, note TEXT, status TEXT DEFAULT 'pending', created INTEGER);
CREATE TABLE IF NOT EXISTS tickets(id TEXT PRIMARY KEY, phone TEXT, name TEXT, subject TEXT, status TEXT DEFAULT 'open', sender TEXT DEFAULT 'user', messages TEXT, created TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS chats(phone TEXT PRIMARY KEY, name TEXT, messages TEXT, updated INTEGER);
CREATE TABLE IF NOT EXISTS barkat_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, user_phone TEXT, action TEXT, request TEXT, response TEXT, ok INTEGER, created TEXT);`);
const hashPass = p => crypto.createHash("sha256").update("rabbani:"+String(p)).digest("hex");
const fmtPh = ph => String(ph||"").replace(/\D/g,"").replace(/^(\d{4})(\d{3})(\d{4})$/,"$1 $2 $3");
/* حساب مالک: نام کاربری Rabani1234 / رمز Rabani12345 */
const OWNER_USER = process.env.OWNER_USERNAME || "Rabani1234";
const OWNER_PASS = process.env.OWNER_PASSWORD || "Rabani12345";
const own = db.prepare("SELECT * FROM users WHERE phone='09043205853'").get();
if(own){
  if(!own.username || own.username==="admin") db.prepare("UPDATE users SET username=?, pass_hash=?, status='approved' WHERE phone='09043205853'").run(OWNER_USER, hashPass(OWNER_PASS));
  else if(!own.pass_hash) db.prepare("UPDATE users SET pass_hash=? WHERE phone='09043205853'").run(hashPass(OWNER_PASS));
}
function chatOut(r){ let m=[]; try{ m=JSON.parse(r.messages||'[]'); }catch(_){} return {phone:r.phone, name:r.name||'کاربر', messages:m, updated:r.updated||0}; }
function tkOut(r){ let msgs=[]; try{ msgs=JSON.parse(r.messages||'[]'); }catch(_){} return {...r, messages:msgs}; }
function userOut(u){ return {name:u.name, phone:fmtPh(u.phone), username:u.username||'', level:u.level||'سطح پایه', isAdmin:isAdminPhone(u.phone), opening:u.opening||0}; }

const SERVICE_SEED = [["charge-mobile-af","شارژ موبایل افغانستان",-52000],["internet-weekly","بسته اینترنتی",-479850],["wallet-charge","شارژ کیف پول",0],["hawala","حواله افغانستان",0],["bill-pay","پرداخت آنلاین",-10000],["af-package","بسته افغانی",-84000],["credit-card","کردیت کارت",-30000],["internet-daily","بسته اینترنتی روزانه",-90000],["mtn-charge","شارژ MTN افغانستان",-45000],["iran-charge","شارژ ایران",-20000],["pubg-uc","خرید یوسی پابجی",-350000],["flight-ticket","بلیط پرواز",-1500000],["af-charge","شارژ افغانستان",-52000]];
for(const [k,n,p] of SERVICE_SEED) db.prepare("INSERT OR IGNORE INTO service_settings(key,name,price,active) VALUES(?,?,?,1)").run(k,n,p);

const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
function signToken(payload){
  const h=b64({alg:"HS256",typ:"JWT"}), p=b64({...payload,exp:Math.floor(Date.now()/1e3)+7*86400});
  const s=crypto.createHmac("sha256",JWT_SECRET||"dev-secret").update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${s}`;
}
function authUser(req){
  const t=(req.headers.authorization||"").replace("Bearer ",""); if(!t) return null;
  const [h,p,s]=t.split("."); if(!h||!p||!s) return null;
  const exp=crypto.createHmac("sha256",JWT_SECRET||"dev-secret").update(`${h}.${p}`).digest("base64url");
  if(exp!==s) return null;
  try{ const pl=JSON.parse(Buffer.from(p,"base64url").toString()); return pl.exp>Date.now()/1e3?pl:null; }catch{ return null; }
}
function json(res,code,obj){ res.writeHead(code,{"Content-Type":"application/json; charset=utf-8","Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"Content-Type,Authorization","Access-Control-Allow-Methods":"GET,POST,OPTIONS"}); res.end(JSON.stringify(obj)); }
function body(req){ return new Promise(r=>{let d="";req.on("data",c=>d+=c);req.on("end",()=>{try{r(JSON.parse(d||"{}"))}catch{r({})}})}); }

/* ================= Barkat secure backend client ================= */
function barkatError(message, code, status, data){ const e=new Error(message||"خطای بابرکت"); e.code=code||"BARKAT_ERROR"; if(status) e.status=status; if(data) e.data=data; return e; }
function redactBarkatPayload(obj){
  try{
    if(obj==null || typeof obj!=="object") return obj;
    const out=Array.isArray(obj)?[]:{};
    for(const k of Object.keys(obj)){
      if(/appkey|token|authorization|password|secret/i.test(k)) out[k]="***";
      else out[k]=redactBarkatPayload(obj[k]);
    }
    return out;
  }catch(_){ return {}; }
}
async function barkatCall(pathname, opts){
  if(!BARKAT_API_TOKEN) throw barkatError("توکن بابرکت در بک‌اند تنظیم نشده است (BARKAT_API_TOKEN)","BARKAT_CONFIG",503);
  const {method="POST", body:payload, timeoutMs=20000} = opts||{};
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(), timeoutMs);
  try{
    const headers={ "Authorization":`Bearer ${BARKAT_API_TOKEN}`, "Accept":"application/json" };
    let bodyStr;
    if(payload!==undefined){ headers["Content-Type"]="application/json"; bodyStr=JSON.stringify(payload); }
    const r=await fetch(BARKAT_API_BASE+pathname,{method,headers,body:bodyStr,signal:ctrl.signal});
    const text=await r.text();
    let data; try{ data=JSON.parse(text); }catch(_){ data={raw:String(text||"").slice(0,1000)}; }
    if(!r.ok){
      const msg = (data&&data.data&&data.data.message) || (data&&data.message) || `خطای سرویس بابرکت (کد ${r.status})`;
      throw barkatError(msg, r.status===401?"BARKAT_AUTH":"BARKAT_HTTP", r.status, data);
    }
    return data;
  }catch(e){
    if(e && e.name==="AbortError") throw barkatError("مهلت ارتباط با سرویس بابرکت به پایان رسید","BARKAT_TIMEOUT",504);
    throw e;
  }finally{ clearTimeout(timer); }
}
let _barkatAccountCache=null, _barkatAccountAt=0;
async function barkatAccount(force){
  if(!force && _barkatAccountCache && (Date.now()-_barkatAccountAt)<5*60*1000) return _barkatAccountCache;
  const j=await barkatCall("/user/info",{method:"GET"});
  if(!j || j.success!==true || !j.data) throw barkatError((j&&j.data&&j.data.message)||"دریافت اطلاعات حساب بابرکت ناموفق بود","BARKAT_ACCOUNT",502,j);
  _barkatAccountCache=j.data; _barkatAccountAt=Date.now(); return j.data;
}
async function barkatAppKey(){
  const acc=await barkatAccount();
  if(!acc || !acc.appKey) throw barkatError("کلید اختصاصی (appKey) در حساب بابرکت یافت نشد","BARKAT_APPKEY",502,acc);
  return acc.appKey;
}
function barkatLog(userPhone, action, payload, result, ok){
  try{
    db.prepare("INSERT INTO barkat_logs(user_phone,action,request,response,ok,created) VALUES(?,?,?,?,?,?)")
      .run(String(userPhone||""), String(action||""), JSON.stringify(redactBarkatPayload(payload||{})).slice(0,4000), JSON.stringify(result||{}).slice(0,4000), ok?1:0, new Date().toISOString());
  }catch(_){}
}
async function barkatHandler(res, phone, action, safePayload, fn){
  try{
    const result=await fn();
    barkatLog(phone,action,safePayload,result,true);
    return json(res,200,result);
  }catch(e){
    const status = e && e.code==="BARKAT_CONFIG" ? 503 : (e && e.code==="BARKAT_TIMEOUT" ? 504 : 502);
    const out={ success:false, error:(e&&e.code)||"BARKAT_ERROR", data:{ message:(e&&e.message)||"خطای سرویس بابرکت" } };
    if(e && e.data && e.data.data && e.data.data.message) out.data.message=e.data.data.message;
    barkatLog(phone,action,safePayload,out,false);
    return json(res,status,out);
  }
}

const MIME={".html":"text/html; charset=utf-8",".css":"text/css",".js":"text/javascript",".svg":"image/svg+xml",".webmanifest":"application/manifest+json"};
const ROOT = __dirname;

const server = http.createServer(async (req,res)=>{
  const url = new URL(req.url, BASE_URL);
  if(req.method==="OPTIONS") return json(res,204,{});
  try{
    if(url.pathname==="/api/health") return json(res,200,{ok:true,brand:"Rabbani Digital",payment:!!MERCHANT,sms:!!KAVENEGAR_KEY,barkat:!!BARKAT_API_TOKEN});

    async function sendOtpSms(phone,code){
      if(!KAVENEGAR_KEY) return false;
      try{
        const r=await fetch(`https://api.kavenegar.com/v1/${KAVENEGAR_KEY}/verify/lookup.json`,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({receptor:phone,token:code,template:KAVENEGAR_TEMPLATE})});
        const d=await r.json(); console.log("[Kavenegar]",JSON.stringify(d).slice(0,300)); return d?.return?.status===200;
      }catch(e){ console.error("SMS error",e); return false; }
    }

    if(url.pathname==="/api/auth/request-otp" && req.method==="POST"){
      const {phone}=await body(req); const clean=String(phone||"").replace(/\D/g,"");
      if(clean.length<10) return json(res,400,{error:"شماره موبایل معتبر نیست"});
      const code = process.env.DEV_OTP==="1" ? "123456" : String(Math.floor(100000+Math.random()*900000));
      db.prepare("INSERT INTO otps(phone,code,expires) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET code=excluded.code,expires=excluded.expires")
        .run(clean,code,Date.now()+120000);
      console.log(`[OTP] ${clean} -> ${code}`);
      const sent = await sendOtpSms(clean,code);
      return json(res,200,{sent, dev_code: process.env.DEV_OTP==="1"?code:undefined, error: (!sent && !KAVENEGAR_KEY)?"پیامک پیکربندی نشده":undefined});
    }
    if(url.pathname==="/api/auth/verify" && req.method==="POST"){
      const {phone,otp,name}=await body(req); const clean=String(phone||"").replace(/\D/g,"");
      const row=db.prepare("SELECT * FROM otps WHERE phone=?").get(clean);
      if(!row || row.code!==String(otp) || row.expires<Date.now()) return json(res,401,{error:"کد تأیید اشتباه یا منقضی است"});
      db.prepare("DELETE FROM otps WHERE phone=?").run(clean);
      const nm=String(name||"").trim().slice(0,60);
      db.prepare("INSERT OR IGNORE INTO users(phone,name) VALUES(?,?)").run(clean,nm||"کاربر ربانی دیجیتال");
      if(nm) db.prepare("UPDATE users SET name=? WHERE phone=? AND name='کاربر ربانی دیجیتال'").run(nm,clean);
      const u=db.prepare("SELECT * FROM users WHERE phone=?").get(clean);
      return json(res,200,{token:signToken({phone:clean}),user:{name:u.name,phone:clean.replace(/^(\d{4})(\d{3})(\d{4})$/,"$1 $2 $3"),level:u.level,isAdmin:isAdminPhone(clean),opening:u.opening||0}});
    }

    /* ===== بررسی پین کد ورود ===== */
    if(url.pathname==="/api/auth/verify-pin" && req.method==="POST"){
      const pm=authUser(req); if(!pm) return json(res,401,{error:"ورود لازم است"});
      const b=await body(req); const u=db.prepare("SELECT * FROM users WHERE phone=?").get(pm.phone);
      if(!u) return json(res,404,{error:"کاربر پیدا نشد"});
      const pin=String(b.pin||"");
      if(u.pin_hash){ if(u.pin_hash!==hashPass(pin)) return json(res,401,{error:"پین کد اشتباه است"}); return json(res,200,{ok:true}); }
      if(pin!=="4030") return json(res,401,{error:"پین کد اشتباه است"});
      db.prepare("UPDATE users SET pin_hash=? WHERE phone=?").run(hashPass(pin),pm.phone);
      return json(res,200,{ok:true});
    }

    /* ===== ثبت‌نام و ورود با نام کاربری/رمز (نسخه آنلاین) ===== */
    if(url.pathname==="/api/auth/register" && req.method==="POST"){
      const b=await body(req);
      const name=String(b.name||"").trim().slice(0,60);
      const phone=String(b.phone||"").replace(/\D/g,"");
      const username=String(b.username||"").trim().slice(0,30);
      const pass=String(b.password||"");
      if(name.length<3) return json(res,400,{error:"نام و نام خانوادگی را کامل وارد کنید"});
      if(!/^0\d{9,12}$/.test(phone)) return json(res,400,{error:"شماره تماس معتبر نیست"});
      if(!/^[A-Za-z0-9_]{3,20}$/.test(username)) return json(res,400,{error:"نام کاربری معتبر نیست"});
      if(pass.length<4) return json(res,400,{error:"رمز عبور باید حداقل ۴ کاراکتر باشد"});
      if(db.prepare("SELECT id FROM users WHERE phone=?").get(phone)) return json(res,409,{error:"این شماره تماس قبلاً ثبت شده است"});
      if(db.prepare("SELECT id FROM users WHERE lower(username)=lower(?)").get(username)) return json(res,409,{error:"این نام کاربری قبلاً ثبت شده است"});
      db.prepare("INSERT INTO users(phone,name,username,pass_hash,status,ref,invite,created,opening,pin_hash) VALUES(?,?,?,?,'pending',?,?,?,0,?)")
        .run(phone,name,username,hashPass(pass),String(b.ref||"").slice(0,40),String(b.invite||"").slice(0,40),new Date().toISOString().slice(0,10), b.pin?hashPass(String(b.pin)):null);
      return json(res,201,{ok:true,status:"pending"});
    }
    if(url.pathname==="/api/auth/login" && req.method==="POST"){
      const b=await body(req);
      const id=String(b.username||"").trim().toLowerCase();
      const ph=String(b.username||"").replace(/\D/g,"");
      const u=db.prepare("SELECT * FROM users WHERE lower(username)=? OR (phone=? AND phone<>'')").get(id, ph||"__none__");
      if(!u || !u.pass_hash || u.pass_hash!==hashPass(String(b.password||""))) return json(res,401,{error:"نام کاربری یا رمز عبور اشتباه است"});
      if(u.status==="pending") return json(res,403,{error:"ثبت‌نام شما هنوز توسط مدیریت تأیید نشده است."+(u.guide?(" پیام مدیر: "+u.guide):"")});
      if(u.status==="rejected") return json(res,403,{error:"ثبت‌نام شما توسط مدیریت رد شد."+(u.guide?(" دلیل/راهنمایی: "+u.guide):"")});
      return json(res,200,{token:signToken({phone:u.phone}), user:userOut(u)});
    }

    /* تنظیمات عمومی خدمات (قیمت/فعال بودن) — بدون ورود قابل خواندن است */
    if(url.pathname==="/api/services" && req.method==="GET")
      return json(res,200, db.prepare("SELECT key,name,price,active FROM service_settings ORDER BY rowid").all().map(s=>({...s,active:!!s.active})));

    const me = authUser(req);
    if(url.pathname.startsWith("/api/") && !me) return json(res,401,{error:"ورود لازم است"});
    /* 🔒 پنل مدیریت: فقط شماره مالک */
    if(url.pathname.startsWith("/api/admin/") && !isAdminPhone(me.phone)) return json(res,403,{error:"دسترسی فقط برای مدیر سامانه است"});

    /* ===== تیکت‌های پشتیبانی (کاربر) ===== */
    if(url.pathname==="/api/tickets" && req.method==="GET")
      return json(res,200, db.prepare("SELECT * FROM tickets WHERE phone=? ORDER BY updated DESC").all(me.phone).map(tkOut));
    if(url.pathname==="/api/tickets" && req.method==="POST"){
      const b=await body(req);
      const id=String(b.id||("T"+Date.now()));
      const msgs=b.messages&&Array.isArray(b.messages)?b.messages:[{from:'user',text:String(b.body||''),time:b.created||''}];
      db.prepare("INSERT OR REPLACE INTO tickets(id,phone,name,subject,status,sender,messages,created,updated) VALUES(?,?,?,?, 'open','user',?,?,?)")
        .run(id,me.phone,String(b.name||me.name||'کاربر'),String(b.subject||''),JSON.stringify(msgs),String(b.created||''),String(b.updated||b.created||''));
      return json(res,201,{id});
    }
    if(url.pathname==="/api/tickets/reply" && req.method==="POST"){
      const b=await body(req); const t=db.prepare("SELECT * FROM tickets WHERE id=?").get(String(b.id||""));
      if(!t || t.phone!==me.phone) return json(res,404,{error:"تیکت پیدا نشد"});
      const msgs=tkOut(t).messages; msgs.push({from:'user',text:String(b.text||''),time:new Date().toISOString()});
      db.prepare("UPDATE tickets SET messages=?, status='open', updated=? WHERE id=?").run(JSON.stringify(msgs),new Date().toISOString(),t.id);
      return json(res,200,{ok:true});
    }
    if(url.pathname==="/api/tickets/close" && req.method==="POST"){
      const b=await body(req); db.prepare("UPDATE tickets SET status='closed' WHERE id=? AND phone=?").run(String(b.id||""),me.phone);
      return json(res,200,{ok:true});
    }

    /* ===== چت پشتیبانی (کاربر) ===== */
    if(url.pathname==="/api/chat" && req.method==="GET"){
      const r=db.prepare("SELECT * FROM chats WHERE phone=?").get(me.phone);
      return json(res,200, r?chatOut(r):{phone:me.phone,name:me.name||'کاربر',messages:[],updated:0});
    }
    if(url.pathname==="/api/chat" && req.method==="POST"){
      const b=await body(req); const r=db.prepare("SELECT * FROM chats WHERE phone=?").get(me.phone);
      const c=r?chatOut(r):{phone:me.phone,name:me.name||'کاربر',messages:[],updated:0};
      c.messages.push({from:'user',text:String(b.text||''),media:String(b.media||''),mediaType:String(b.mediaType||''),time:b.time||new Date().toISOString()});
      c.updated=Date.now();
      db.prepare("INSERT INTO chats(phone,name,messages,updated) VALUES(?,?,?,?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name,messages=excluded.messages,updated=excluded.updated")
        .run(me.phone, me.name||'کاربر', JSON.stringify(c.messages), c.updated);
      return json(res,200,{ok:true});
    }

    /* ===== کارت‌های مقصد ===== */
    if(url.pathname==="/api/cards" && req.method==="GET")
      return json(res,200, db.prepare("SELECT id,bank,holder,num,account,sheba,image FROM cards ORDER BY id").all());
    if(url.pathname==="/api/admin/cards" && req.method==="POST"){
      const b=await body(req);
      if(!String(b.num||"").trim()) return json(res,400,{error:"شماره کارت لازم است"});
      const info=db.prepare("INSERT INTO cards(bank,holder,num,account,sheba,image) VALUES(?,?,?,?,?,?)")
        .run(String(b.bank||""),String(b.holder||""),String(b.num||""),String(b.account||""),String(b.sheba||""),String(b.image||""));
      return json(res,201,{id:info.lastInsertRowid});
    }
    if(url.pathname==="/api/admin/cards/delete" && req.method==="POST"){
      const b=await body(req); db.prepare("DELETE FROM cards WHERE id=?").run(Number(b.id||0)); return json(res,200,{ok:true});
    }

    /* ===== فیش‌های واریزی ===== */
    if(url.pathname==="/api/receipts" && req.method==="GET")
      return json(res,200, db.prepare("SELECT * FROM receipts WHERE phone=? ORDER BY created DESC").all(me.phone).map(r=>({...r,dest:r.dest?JSON.parse(r.dest):null})));
    if(url.pathname==="/api/receipts" && req.method==="POST"){
      const b=await body(req);
      const id="RC"+Date.now();
      db.prepare("INSERT INTO receipts(id,phone,name,unit,amount,type,dest,image,date,time,note,status,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(id,me.phone,String(b.name||me.name||"کاربر"),String(b.unit||"تومان"),Number(b.amount||0),String(b.type||"کارت به کارت"),JSON.stringify(b.dest||{}),String(b.image||""),String(b.date||new Date().toISOString().slice(0,10)),String(b.time||""),String(b.note||""),"pending",Date.now());
      return json(res,201,{id,status:"pending"});
    }
    if(url.pathname==="/api/admin/receipts" && req.method==="GET")
      return json(res,200, db.prepare("SELECT * FROM receipts ORDER BY created DESC").all().map(r=>({...r,dest:r.dest?JSON.parse(r.dest):null})));
    if(url.pathname==="/api/admin/receipts/action" && req.method==="POST"){
      const b=await body(req); const r=db.prepare("SELECT * FROM receipts WHERE id=?").get(String(b.id||""));
      if(!r) return json(res,404,{error:"فیش پیدا نشد"});
      const status = ["approved","rejected","pending"].includes(b.status)?b.status:"pending";
      if(status==="approved" && r.status!=="approved")
        db.prepare("INSERT INTO transactions(user_phone,title,amount,date,kind) VALUES(?,?,?,?,?)").run(r.phone,"تأیید فیش واریزی — "+(r.type||"کارت به کارت"),Number(r.amount||0),r.date||new Date().toISOString().slice(0,10),"receipt");
      if(status!=="approved" && r.status==="approved")
        db.prepare("DELETE FROM transactions WHERE user_phone=? AND kind='receipt' AND title=? AND amount=?").run(r.phone,"تأیید فیش واریزی — "+(r.type||"کارت به کارت"),Number(r.amount||0));
      db.prepare("UPDATE receipts SET status=? WHERE id=?").run(status,r.id);
      return json(res,200,{ok:true,status});
    }

    /* ===== ثبت‌نام‌ها در پنل مدیریت ===== */
    if(url.pathname==="/api/admin/registrations" && req.method==="GET")
      return json(res,200, db.prepare("SELECT phone,name,username,level,status,guide,ref,invite,created FROM users ORDER BY id DESC").all());
    if(url.pathname==="/api/admin/registrations/action" && req.method==="POST"){
      const b=await body(req); const ph=String(b.phone||"").replace(/\D/g,"");
      const st = ["approved","rejected","pending"].includes(b.status)?b.status:"pending";
      db.prepare("UPDATE users SET status=?, guide=? WHERE phone=?").run(st, st==="approved"?"":String(b.guide||""), ph);
      return json(res,200,{ok:true});
    }

    /* ===== تنظیمات حساب کاربر (رمز و پین) ===== */
    if(url.pathname==="/api/auth/change-password" && req.method==="POST"){
      const b=await body(req); const u=db.prepare("SELECT * FROM users WHERE phone=?").get(me.phone);
      if(!u || u.pass_hash!==hashPass(String(b.old||""))) return json(res,400,{error:"رمز عبور فعلی اشتباه است"});
      if(String(b.new||"").length<4) return json(res,400,{error:"رمز جدید باید حداقل ۴ کاراکتر باشد"});
      db.prepare("UPDATE users SET pass_hash=? WHERE phone=?").run(hashPass(String(b.new)),me.phone);
      return json(res,200,{ok:true});
    }
    if(url.pathname==="/api/auth/pin" && req.method==="POST"){
      const b=await body(req); const u=db.prepare("SELECT * FROM users WHERE phone=?").get(me.phone);
      if(!u) return json(res,404,{error:"کاربر پیدا نشد"});
      if(u.pin_hash && u.pin_hash!==hashPass(String(b.old||""))) return json(res,400,{error:"پین فعلی اشتباه است"});
      if(String(b.new||"").length<4) return json(res,400,{error:"پین جدید باید حداقل ۴ رقم باشد"});
      db.prepare("UPDATE users SET pin_hash=? WHERE phone=?").run(hashPass(String(b.new)),me.phone);
      return json(res,200,{ok:true});
    }
    if(url.pathname==="/api/transactions" && req.method==="GET")
      return json(res,200, db.prepare("SELECT title,amount,date,time,status,kind FROM transactions WHERE user_phone=? ORDER BY id DESC").all(me.phone));
    if(url.pathname==="/api/transactions" && req.method==="POST"){
      const {title,amount,date,time,status}=await body(req);
      const d=date||new Date().toISOString().slice(0,10);
      const info=db.prepare("INSERT INTO transactions(user_phone,title,amount,date,time,status) VALUES(?,?,?,?,?,?)").run(me.phone,String(title),Number(amount),d,String(time||""),String(status||"done"));
      return json(res,201,{id:info.lastInsertRowid,title,amount:Number(amount),date:d,time:String(time||""),status:String(status||"done")});
    }
    /* ===== پنل مدیریت مالک ===== */
    if(url.pathname==="/api/admin/stats"){
      const t=db.prepare("SELECT COUNT(*) c,COALESCE(SUM(CASE WHEN amount>0 THEN amount ELSE 0 END),0) inp,COALESCE(SUM(CASE WHEN amount<0 THEN -amount ELSE 0 END),0) outp FROM transactions").get();
      const p=db.prepare("SELECT COUNT(*) c,COALESCE(SUM(amount),0) s FROM payments WHERE status='paid'").get();
      const pend=db.prepare("SELECT COUNT(*) c FROM payments WHERE status='pending'").get();
      return json(res,200,{users:db.prepare("SELECT COUNT(*) c FROM users").get().c,txCount:t.c,volumeIn:t.inp,volumeOut:t.outp,paidSum:p.s,paidCount:p.c,pendingPayments:pend.c,hawala:db.prepare("SELECT COUNT(*) c FROM transactions WHERE title LIKE '%حواله%'").get().c});
    }
    if(url.pathname==="/api/admin/users" && req.method==="GET")
      return json(res,200, db.prepare(`SELECT u.phone,u.name,u.username,u.level,u.status,u.opening,COALESCE(SUM(t.amount),0) txSum,COUNT(t.id) txCount FROM users u LEFT JOIN transactions t ON t.user_phone=u.phone GROUP BY u.phone ORDER BY u.id`).all().map(u=>({...u,balance:(u.opening||0)+u.txSum,isAdmin:isAdminPhone(u.phone)})));
    if(url.pathname==="/api/admin/users/level" && req.method==="POST"){
      const {phone,level}=await body(req);
      if(!["سطح پایه","سطح طلایی"].includes(level)) return json(res,400,{error:"سطح نامعتبر"});
      db.prepare("UPDATE users SET level=? WHERE phone=?").run(level,String(phone).replace(/\D/g,""));
      return json(res,200,{ok:true});
    }
    if(url.pathname==="/api/admin/users/adjust" && req.method==="POST"){
      const {phone,amount,type,note}=await body(req); const amt=Math.abs(Number(amount||0));
      const ph=String(phone||"").replace(/\D/g,"");
      if(!ph||!amt) return json(res,400,{error:"کاربر یا مبلغ نامعتبر است"});
      const signed = type==="debit" ? -amt : amt;
      const title = (type==="debit"?"برداشت توسط مدیریت":"افزایش موجودی توسط مدیریت") + (note?" — "+String(note).slice(0,60):"");
      db.prepare("INSERT INTO transactions(user_phone,title,amount,date,kind) VALUES(?,?,?,?,?)").run(ph,title,signed,new Date().toISOString().slice(0,10),"admin-adjust");
      return json(res,200,{ok:true});
    }
    if(url.pathname==="/api/admin/transactions" && req.method==="GET"){
      const ph=(url.searchParams.get("phone")||"").replace(/\D/g,""), tp=url.searchParams.get("type")||"all";
      let q="SELECT t.title,t.amount,t.date,t.kind,u.name,u.phone AS user_phone FROM transactions t LEFT JOIN users u ON u.phone=t.user_phone WHERE 1=1";
      if(ph){ q+=" AND t.user_phone=?"; }
      if(tp==="in") q+=" AND t.amount>0"; if(tp==="out") q+=" AND t.amount<0";
      q+=" ORDER BY t.id DESC LIMIT 100";
      return json(res,200, ph? db.prepare(q).all(ph) : db.prepare(q).all());
    }
    if(url.pathname==="/api/admin/services" && req.method==="GET")
      return json(res,200, db.prepare("SELECT key,name,price,active FROM service_settings ORDER BY rowid").all().map(s=>({...s,active:!!s.active})));
    if(url.pathname==="/api/admin/services" && req.method==="PUT"){
      const {key,price,active}=await body(req);
      db.prepare("UPDATE service_settings SET price=?,active=? WHERE key=?").run(Number(price||0), active?1:0, String(key));
      return json(res,200,{ok:true});
    }
    if(url.pathname==="/api/admin/payments" && req.method==="GET")
      return json(res,200, db.prepare("SELECT p.amount,p.status,p.ref_id,p.date,u.name,u.phone AS user_phone FROM payments p LEFT JOIN users u ON u.phone=p.user_phone ORDER BY p.id DESC LIMIT 50").all());
    /* ===== تیکت‌های پشتیبانی (مدیر) ===== */
    if(url.pathname==="/api/admin/tickets" && req.method==="GET")
      return json(res,200, db.prepare("SELECT * FROM tickets ORDER BY updated DESC").all().map(tkOut));
    if(url.pathname==="/api/admin/tickets/reply" && req.method==="POST"){
      const b=await body(req); const t=db.prepare("SELECT * FROM tickets WHERE id=?").get(String(b.id||""));
      if(!t) return json(res,404,{error:"تیکت پیدا نشد"});
      const msgs=tkOut(t).messages; msgs.push({from:'admin',text:String(b.text||''),time:new Date().toISOString()});
      db.prepare("UPDATE tickets SET messages=?, status='answered', updated=? WHERE id=?").run(JSON.stringify(msgs),new Date().toISOString(),t.id);
      return json(res,200,{ok:true});
    }
    if(url.pathname==="/api/admin/tickets/status" && req.method==="POST"){
      const b=await body(req); const st=["open","answered","closed"].includes(b.status)?b.status:"open";
      db.prepare("UPDATE tickets SET status=?, updated=? WHERE id=?").run(st,new Date().toISOString(),String(b.id||""));
      return json(res,200,{ok:true});
    }

    /* ===== چت پشتیبانی (مدیر) ===== */
    if(url.pathname==="/api/admin/chats" && req.method==="GET")
      return json(res,200, db.prepare("SELECT * FROM chats ORDER BY updated DESC").all().map(chatOut));
    if(url.pathname==="/api/admin/chat/reply" && req.method==="POST"){
      const b=await body(req); const ph=String(b.phone||"").replace(/\D/g,"");
      if(!ph) return json(res,400,{error:"شماره کاربر لازم است"});
      const r=db.prepare("SELECT * FROM chats WHERE phone=?").get(ph);
      const u=db.prepare("SELECT * FROM users WHERE phone=?").get(ph);
      const c=r?chatOut(r):{phone:ph,name:(u&&u.name)||'کاربر',messages:[],updated:0};
      c.messages.push({from:'admin',text:String(b.text||''),media:String(b.media||''),mediaType:String(b.mediaType||''),time:b.time||new Date().toISOString()});
      c.updated=Date.now();
      db.prepare("INSERT INTO chats(phone,name,messages,updated) VALUES(?,?,?,?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name,messages=excluded.messages,updated=excluded.updated")
        .run(ph, c.name||'کاربر', JSON.stringify(c.messages), c.updated);
      return json(res,200,{ok:true});
    }

    /* قیمت‌های بسته‌ها (توسط مالک در پنل مدیریت ویرایش می‌شود) */
    if(url.pathname==="/api/packages/prices" && req.method==="GET")
      return json(res,200, db.prepare("SELECT net,pkg_key,buy,sell,active FROM package_prices").all().map(r=>({...r,active:!!r.active})));
    if(url.pathname==="/api/admin/package-prices" && req.method==="PUT"){
      const {net,pkg_key,buy,sell,active}=await body(req);
      db.prepare(`INSERT INTO package_prices(net,pkg_key,buy,sell,active) VALUES(?,?,?,?,?)
        ON CONFLICT(net,pkg_key) DO UPDATE SET buy=excluded.buy,sell=excluded.sell,active=excluded.active`)
        .run(String(net),String(pkg_key),Number(buy||0),Number(sell||0),active?1:0);
      return json(res,200,{ok:true});
    }
    if(url.pathname==="/api/admin/settings")
      return json(res,200,{payment:!!MERCHANT,sms:!!KAVENEGAR_KEY,adminCount:ADMIN_PHONES.length,adminMasked:ADMIN_PHONES.map(p=>"•••"+p.slice(-2)),baseUrl:BASE_URL});
    /* زرین‌پال */
    if(url.pathname==="/api/payments/zarinpal/request" && req.method==="POST"){
      if(!MERCHANT) return json(res,503,{error:"درگاه پرداخت پیکربندی نشده (MERCHANT_ID)"});
      const {amount}=await body(req);
      const r=await fetch("https://api.zarinpal.com/pg/v4/payment/request.json",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({merchant_id:MERCHANT,amount:Number(amount),description:"شارژ کیف پول ربانی دیجیتال",callback_url:`${BASE_URL}/api/payments/zarinpal/verify`,metadata:{mobile:me.phone}})});
      const d=await r.json();
      if(d.data?.code!==200) return json(res,502,{error:"خطای درگاه",detail:d});
      db.prepare("INSERT INTO payments(user_phone,amount,authority,date) VALUES(?,?,?,?)").run(me.phone,Number(amount),d.data.authority,new Date().toISOString());
      return json(res,200,{payment_url:`https://www.zarinpal.com/pg/StartPay/${d.data.authority}`});
    }
    if(url.pathname==="/api/payments/zarinpal/verify"){
      const authority=url.searchParams.get("Authority"), status=url.searchParams.get("Status");
      const pay=db.prepare("SELECT * FROM payments WHERE authority=?").get(authority||"");
      if(!pay||status!=="OK") return json(res,400,{ok:false,error:"پرداخت لغو شد"});
      const r=await fetch("https://api.zarinpal.com/pg/v4/payment/verify.json",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({merchant_id:MERCHANT,amount:pay.amount,authority})});
      const d=await r.json();
      if(d.data?.code!==200) return json(res,400,{ok:false,error:"تأیید پرداخت ناموفق"});
      db.prepare("UPDATE payments SET status='paid',ref_id=? WHERE id=?").run(String(d.data.ref_id),pay.id);
      db.prepare("INSERT INTO transactions(user_phone,title,amount,date,kind) VALUES(?,?,?,?,?)").run(pay.user_phone,"شارژ کیف پول - پرداخت آنلاین زرین‌پال",pay.amount,new Date().toISOString().slice(0,10),"charge");
      res.writeHead(302,{Location:"/?paid=1"}); return res.end();
    }
    /* ===== سرویس‌های بابرکت (Barkat API) — از طریق بک‌اند امن ===== */
    if(url.pathname==="/api/admin/barkat/account" && req.method==="GET"){
      if(!BARKAT_API_TOKEN) return json(res,503,{success:false,error:"BARKAT_CONFIG",data:{message:"توکن بابرکت در بک‌اند تنظیم نشده است (BARKAT_API_TOKEN)"}});
      return barkatHandler(res, me.phone, "account", {}, async()=>{
        const info=await barkatAccount(true);
        return {success:true,data:info};
      });
    }
    if(url.pathname==="/api/barkat/status" && req.method==="GET"){
      return json(res,200,{configured:!!BARKAT_API_TOKEN,base:BARKAT_API_BASE});
    }
    if(url.pathname==="/api/barkat/charge/iran" && req.method==="POST"){
      const b=await body(req);
      const type=String(b.type||"").trim(), mobile=String(b.mobile||"").replace(/\D/g,""), value=Number(b.value||0);
      const otherData=(b.otherData && typeof b.otherData==="object" && !Array.isArray(b.otherData))?b.otherData:{};
      if(!["MTN","MCI","RTL","SHT","aptel"].includes(type)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"اپراتور ایران نامعتبر است"}});
      if(!/^09\d{9}$/.test(mobile)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"شماره موبایل ایران باید با 09 و ۱۱ رقم باشد"}});
      if(!(value>0)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"مبلغ شارژ نامعتبر است"}});
      const safe={type,mobile,value,otherData};
      return barkatHandler(res, me.phone, "charge-iran", safe, async()=>{
        const appKey=await barkatAppKey();
        return barkatCall("/transaction/charge/add",{method:"POST",body:{appKey,type,mobile,value,otherData}});
      });
    }
    if(url.pathname==="/api/barkat/charge/afghanistan" && req.method==="POST"){
      const b=await body(req);
      const mobile=String(b.mobile||"").replace(/\D/g,""), value=Number(b.value||0);
      const otherData=(b.otherData && typeof b.otherData==="object" && !Array.isArray(b.otherData))?b.otherData:{};
      if(!/^\d{9,15}$/.test(mobile)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"شماره موبایل افغانستان نامعتبر است"}});
      if(!(value>0)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"مبلغ شارژ نامعتبر است"}});
      const safe={mobile,value,otherData};
      return barkatHandler(res, me.phone, "charge-afghanistan", safe, async()=>{
        const appKey=await barkatAppKey();
        return barkatCall("/transaction/charge/afghanistan/add",{method:"POST",body:{appKey,mobile,value,otherData}});
      });
    }
    if(url.pathname==="/api/barkat/internet/ir/list" && (req.method==="GET"||req.method==="POST")){
      return barkatHandler(res, me.phone, "internet-ir-list", {}, async()=>{
        const appKey=await barkatAppKey();
        return barkatCall("/transaction/internet/list",{method:"POST",body:{appKey}});
      });
    }
    if(url.pathname==="/api/barkat/internet/add" && req.method==="POST"){
      const b=await body(req);
      const type=String(b.type||"").trim(), mobile=String(b.mobile||"").replace(/\D/g,"");
      const internetType=String(b.internet_type||"").trim(), simType=String(b.sim_type||"").trim();
      const productId=String(b.product_id==null?"":b.product_id).trim();
      const otherData=(b.otherData && typeof b.otherData==="object" && !Array.isArray(b.otherData))?b.otherData:{};
      if(!["MTN","MCI","RTL","SHT"].includes(type)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"اپراتور ایران نامعتبر است"}});
      if(!/^09\d{9}$/.test(mobile)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"شماره موبایل ایران باید با 09 و ۱۱ رقم باشد"}});
      if(!internetType || !simType || !productId) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"نوع بسته، نوع سیم‌کارت و شناسه بسته لازم است"}});
      const safe={type,mobile,internet_type:internetType,sim_type:simType,product_id:productId,otherData};
      return barkatHandler(res, me.phone, "internet-ir-add", safe, async()=>{
        const appKey=await barkatAppKey();
        return barkatCall("/transaction/internet/add",{method:"POST",body:{appKey,type,mobile,internet_type:internetType,sim_type:simType,product_id:productId,otherData}});
      });
    }
    if(url.pathname==="/api/barkat/internet/af/list" && req.method==="POST"){
      const b=await body(req);
      const type=String(b.type||"").trim();
      if(!["etisalat","atoma","roshan","awcc","salam"].includes(type)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"اپراتور افغانستان نامعتبر است"}});
      return barkatHandler(res, me.phone, "internet-af-list", {type}, async()=>{
        const appKey=await barkatAppKey();
        return barkatCall("/transaction/internet/afghanistan/list",{method:"POST",body:{appKey,type}});
      });
    }
    if(url.pathname==="/api/barkat/internet/af/add" && req.method==="POST"){
      const b=await body(req);
      const packageId=Number(b.package_id||0), mobile=String(b.mobile||"").replace(/\D/g,"");
      const otherData=(b.otherData && typeof b.otherData==="object" && !Array.isArray(b.otherData))?b.otherData:{};
      const payload={package_id:packageId,mobile,otherData};
      if(b.tableId!==undefined && b.tableId!==null && b.tableId!=="") payload.tableId=Number(b.tableId);
      if(!(packageId>0)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"شناسه بسته نامعتبر است"}});
      if(!/^\d{9,15}$/.test(mobile)) return json(res,400,{success:false,error:"ورودی نامعتبر",data:{message:"شماره موبایل افغانستان نامعتبر است"}});
      return barkatHandler(res, me.phone, "internet-af-add", payload, async()=>{
        const appKey=await barkatAppKey();
        return barkatCall("/transaction/internet/afghanistan/add",{method:"POST",body:{appKey,...payload}});
      });
    }
    if(url.pathname.startsWith("/api/")) return json(res,404,{error:"یافت نشد"});

    /* فایل‌های وب‌اپ */
    const file = url.pathname==="/" ? "index.html" : url.pathname.slice(1);
    const fp = path.join(ROOT,file);
    if(!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()){ res.writeHead(404); return res.end("404"); }
    res.writeHead(200,{"Content-Type":MIME[path.extname(fp)]||"application/octet-stream"});
    fs.createReadStream(fp).pipe(res);
  }catch(e){ console.error(e); json(res,500,{error:"خطای سرور"}); }
});
server.listen(PORT,()=>console.log(`Rabbani Digital online: ${BASE_URL}`));
