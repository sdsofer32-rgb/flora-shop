import express from "express";
import dotenv from "dotenv";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

dotenv.config();
const app = express();
const PORT = Number(process.env.PORT || 3000);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, "data", "orders.json");
const sessions = new Map();

app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(__dirname, "public")));

const CATALOG = {
  "Нежное утро": 4900,
  "Солнечный день": 3600,
  "Белая история": 5200,
  "Тихая нежность": 4300,
  "Яркий момент": 3900,
  "Флора № 01": 5700
};
const ORDER_STATUSES = ["Новый", "Подтверждён", "Готовится", "Передан курьеру", "Выполнен", "Отменён"];

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"]/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[ch]));
}
async function readOrders() {
  try { return JSON.parse(await fs.readFile(DATA_FILE, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return []; throw e; }
}
async function writeOrders(orders) {
  await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
  const temp = DATA_FILE + ".tmp";
  await fs.writeFile(temp, JSON.stringify(orders, null, 2), { mode: 0o600 });
  await fs.rename(temp, DATA_FILE);
}
function getSession(req) {
  const sid = req.headers.cookie?.split(";").map(x=>x.trim()).find(x=>x.startsWith("flora_admin="))?.slice("flora_admin=".length);
  if (!sid) return null;
  const session = sessions.get(sid);
  if (!session || session.expires < Date.now()) { sessions.delete(sid); return null; }
  return session;
}
function requireAdmin(req, res, next) {
  if (!getSession(req)) return res.status(401).json({ error: "Войдите в кабинет администратора." });
  next();
}
function timingSafeEqualText(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

async function createYooKassaPayment({ amount, orderId, description }) {
  const shopId = process.env.YOOKASSA_SHOP_ID;
  const secretKey = process.env.YOOKASSA_SECRET_KEY;
  if (!shopId || !secretKey) {
    const error = new Error("Онлайн-оплата пока не подключена. Выберите оплату при получении.");
    error.status = 503;
    throw error;
  }
  const auth = Buffer.from(`${shopId}:${secretKey}`).toString("base64");
  const response = await fetch("https://api.yookassa.ru/v3/payments", {
    method: "POST",
    headers: {"Authorization":`Basic ${auth}`,"Content-Type":"application/json","Idempotence-Key":crypto.randomUUID()},
    body: JSON.stringify({
      amount:{value:amount.toFixed(2),currency:"RUB"},capture:true,
      confirmation:{type:"redirect",return_url:process.env.SITE_URL||`http://localhost:${PORT}`},
      description,metadata:{order_id:orderId}
    })
  });
  const data = await response.json();
  if (!response.ok) { console.error("YooKassa:",data); throw new Error("Не удалось создать платёж."); }
  return data;
}

app.post("/api/orders", async (req, res) => {
  try {
    const { customer, items, paymentMethod } = req.body || {};
    if (!customer || !Array.isArray(items) || !items.length) return res.status(400).json({error:"Заполните данные и добавьте букет."});
    const name=String(customer.name||"").trim(), phone=String(customer.phone||"").trim(), address=String(customer.address||"").trim(), comment=String(customer.comment||"").trim();
    if (!name||!phone||!address||name.length>80||phone.length>30||address.length>250||comment.length>500) return res.status(400).json({error:"Проверьте имя, телефон и адрес."});
    if (!["cash","online"].includes(paymentMethod)) return res.status(400).json({error:"Выберите способ оплаты."});
    let total=0; const safeItems=[];
    for(const item of items){const price=CATALOG[item?.name],qty=Number(item?.qty);if(!price||!Number.isInteger(qty)||qty<1||qty>20)return res.status(400).json({error:"Некорректный товар или количество."});total+=price*qty;safeItems.push({name:item.name,qty,price});}
    if(total>50000000)return res.status(400).json({error:"Сумма заказа слишком большая."});
    const orderId=`FL-${Date.now().toString(36).toUpperCase()}`;
    const order={id:orderId,createdAt:new Date().toISOString(),customer:{name,phone,address,comment},items:safeItems,total,paymentMethod,paymentStatus:paymentMethod==="online"?"Ожидает оплаты":"Оплата при получении",status:"Новый",paymentId:null};
    let payment=null;
    if(paymentMethod==="online"){payment=await createYooKassaPayment({amount:total,orderId,description:`Заказ ${orderId} — ФЛОРА`});order.paymentId=payment.id;}
    const orders=await readOrders();orders.unshift(order);await writeOrders(orders);
    return res.status(201).json({orderId,confirmationUrl:payment?.confirmation?.confirmation_url||null,message:"Заказ сохранён"});
  }catch(error){console.error(error);return res.status(error.status||500).json({error:error.status?error.message:"Не удалось оформить заказ. Попробуйте позже."});}
});

app.post("/api/admin/login", (req,res) => {
  const {username,password}=req.body||{};
  const adminUser=process.env.ADMIN_USERNAME||"admin";
  const adminPassword=process.env.ADMIN_PASSWORD;
  if(!adminPassword)return res.status(503).json({error:"Администратор ещё не настроил пароль. Заполните ADMIN_PASSWORD в .env на сервере."});
  if(!timingSafeEqualText(username,adminUser)||!timingSafeEqualText(password,adminPassword))return res.status(401).json({error:"Неверный логин или пароль."});
  const sid=crypto.randomBytes(32).toString("hex");
  sessions.set(sid,{expires:Date.now()+8*60*60*1000});
  res.setHeader("Set-Cookie",`flora_admin=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${process.env.NODE_ENV==="production"?"; Secure":""}`);
  res.json({ok:true});
});
app.post("/api/admin/logout",(req,res)=>{const s=getSession(req);if(s){const sid=req.headers.cookie?.split(";").map(x=>x.trim()).find(x=>x.startsWith("flora_admin="))?.slice(12);if(sid)sessions.delete(sid);}res.setHeader("Set-Cookie","flora_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");res.json({ok:true});});
app.get("/api/admin/orders",requireAdmin,async(_req,res)=>{const orders=await readOrders();res.json({orders});});
app.patch("/api/admin/orders/:id",requireAdmin,async(req,res)=>{const {status}=req.body||{};if(!ORDER_STATUSES.includes(status))return res.status(400).json({error:"Неизвестный статус."});const orders=await readOrders();const order=orders.find(o=>o.id===req.params.id);if(!order)return res.status(404).json({error:"Заказ не найден."});order.status=status;order.updatedAt=new Date().toISOString();await writeOrders(orders);res.json({ok:true,order});});

app.post("/api/yookassa-webhook",async(req,res)=>{
  try{
    const event=req.body,paymentId=event?.object?.id;
    if(!paymentId||!["payment.succeeded","payment.canceled"].includes(event?.event))return res.sendStatus(200);
    const shopId=process.env.YOOKASSA_SHOP_ID,secretKey=process.env.YOOKASSA_SECRET_KEY;
    if(!shopId||!secretKey)return res.sendStatus(503);
    const auth=Buffer.from(`${shopId}:${secretKey}`).toString("base64");
    const verify=await fetch(`https://api.yookassa.ru/v3/payments/${encodeURIComponent(paymentId)}`,{headers:{Authorization:`Basic ${auth}`}});
    if(!verify.ok)return res.sendStatus(400);
    const payment=await verify.json(),orders=await readOrders(),order=orders.find(o=>o.paymentId===payment.id);
    if(order&&payment.status==="succeeded"){order.paymentStatus="Оплачен";order.paidAt=new Date().toISOString();await writeOrders(orders);}
    if(order&&payment.status==="canceled"){order.paymentStatus="Платёж отменён";await writeOrders(orders);}
    return res.sendStatus(200);
  }catch(e){console.error("Webhook:",e);return res.sendStatus(500);}
});
app.get("/health",(_req,res)=>res.json({ok:true,shop:"ФЛОРА"}));
app.listen(PORT,()=>console.log(`ФЛОРА: http://localhost:${PORT}`));
