import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { db, logEvento } from "./db.js";
import { asaas } from "./asaas.js";
import { liberarVenda, liberarEmpresa, incluirDependentes, bloquearBeneficiario, desbloquearBeneficiario, obterMatricula, protheusConfig } from "./protheus.js";
import { PLANOS, getPlano, calcularValor, calcularValorEmpresa, precoPorVidaPME, FAIXAS_PME, PME_LIMITE_COTACAO, FORMAS_PAGAMENTO, GRAUS_PARENTESCO, ESTADOS_CIVIS, SEXOS, BILLING_TYPES, MOTIVOS_BLOQUEIO, validarNomeANS } from "./planos.js";
import { seedAdmin, autenticar, criarSessao, obterSessao, destruirSessao, parseCookies, verificarApiKey } from "./auth.js";

const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL || ""; // pós-venda (banneg-eventos)
const N8N_WEBHOOK_COBRANCA_URL = process.env.N8N_WEBHOOK_COBRANCA_URL || ""; // recuperação (banneg-cobranca)
const N8N_WEBHOOK_TOKEN = process.env.N8N_WEBHOOK_TOKEN || "";
// Valida o token compartilhado com o N8N nas rotas máquina-a-máquina.
const tokenOk = (req) => !!N8N_WEBHOOK_TOKEN && req.headers["x-banneg-token"] === N8N_WEBHOOK_TOKEN;

const AUTO_BLOQUEAR_VENCIDO = String(process.env.AUTO_BLOQUEAR_VENCIDO || "false").toLowerCase() === "true";
const SYNC_MIN = Number(process.env.ASAAS_SYNC_MINUTES || 5);
let ultimaSync = null;

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = join(__dirname, "..", "public");
const app = express();
app.use(express.json({ limit: "1mb" }));

seedAdmin();

// ---- autenticação: sessão via cookie httpOnly ----
const CAMINHOS_PUBLICOS = new Set([
  "/login.html", "/styles.css", "/favicon.ico",
  "/api/login", "/api/logout", "/api/health", "/webhooks/asaas",
  // autocadastro público (link enviado ao cliente pela IA)
  "/checkout", "/checkout.html", "/api/checkout", "/api/checkout/meta",
  // snapshot do disparo empurrado pelo N8N (máquina-a-máquina, validado por token)
  "/api/disparo-stats",
  // recuperação: link novo de uma cobrança (N8N, validado por token)
  "/cobranca/regenerar",
  // Nível 2 — N8N lê pendentes / grava status / marca engajamento (validado por token)
  "/api/disparo-contatos/pendentes",
  "/api/disparo-contatos/status",
  "/api/disparo-contatos/respondeu",
]);

app.use((req, res, next) => {
  req.cookies = parseCookies(req);
  if (CAMINHOS_PUBLICOS.has(req.path)) return next();

  // Integração máquina-a-máquina (N8N) via chave de API
  if (verificarApiKey(req)) {
    req.usuario = { nome: "N8N", login: "n8n", papel: "integracao" };
    return next();
  }

  const sess = obterSessao(req.cookies.sid);
  if (!sess) {
    if (req.path.startsWith("/api/")) return res.status(401).json({ erro: "não autenticado" });
    return res.redirect("/login.html");
  }
  req.usuario = sess;
  next();
});

// rotas de sessão
app.post("/api/login", (req, res) => {
  const u = autenticar(req.body?.login, req.body?.senha);
  if (!u) return res.status(401).json({ erro: "Usuário ou senha inválidos." });
  const token = criarSessao(u);
  res.setHeader("Set-Cookie", `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${12 * 3600}`);
  logEvento("login", u.login, { papel: u.papel });
  res.json({ ok: true, nome: u.nome, papel: u.papel });
});

app.post("/api/logout", (req, res) => {
  destruirSessao(req.cookies?.sid);
  res.setHeader("Set-Cookie", "sid=; HttpOnly; Path=/; Max-Age=0");
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => res.json({ nome: req.usuario.nome, login: req.usuario.login, papel: req.usuario.papel }));

// URL amigável do autocadastro: /checkout -> checkout.html
app.get("/checkout", (req, res) => res.sendFile(join(publicDir, "checkout.html")));

app.use(express.static(publicDir));

// ===== Disparo de prospecção =====
// O N8N empurra o snapshot a cada 15 min (público + token). Guardamos só o último estado.
app.post("/api/disparo-stats", (req, res) => {
  if (!N8N_WEBHOOK_TOKEN || req.headers["x-banneg-token"] !== N8N_WEBHOOK_TOKEN) {
    return res.status(403).json({ erro: "token inválido" });
  }
  const body = req.body && typeof req.body === "object" ? req.body : {};
  db.prepare(
    `INSERT INTO disparo_stats (id, payload, recebido_em) VALUES (1, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, recebido_em=excluded.recebido_em`
  ).run(JSON.stringify(body));
  res.json({ ok: true });
});
// Leitura pro dashboard (sessão). Conta os status DIRETO da base `disparo_contatos`,
// que é a fonte da verdade desde o Nível 2. O antigo "push" do N8N (disparo_stats)
// virou redundante — o dado já está aqui, então o painel reflete o estado em tempo real.
app.get("/api/disparo", (req, res) => {
  const b = db.prepare(`
    SELECT
      COUNT(*)                                                                    AS total,
      SUM(status='enviado')                                                       AS enviado,
      SUM(status='nao_enviado')                                                   AS pendente,
      SUM(status='falha')                                                         AS falha,
      SUM(status='optout')                                                        AS optout,
      SUM(status='processando')                                                   AS processando,
      SUM(status='enviado' AND date(enviado_em,'-03:00')=date('now','-03:00'))    AS enviados_hoje
    FROM disparo_contatos
  `).get();
  const enviado = b.enviado || 0, falha = b.falha || 0;
  const taxa_sucesso = (enviado + falha) ? Number(((enviado / (enviado + falha)) * 100).toFixed(1)) : 0;
  res.json({
    total: b.total || 0,
    enviado,
    pendente: b.pendente || 0,
    falha,
    optout: b.optout || 0,
    processando: b.processando || 0,
    enviados_hoje: b.enviados_hoje || 0,
    taxa_sucesso,
    atualizado_em: new Date().toISOString(),
  });
});

// ===== Recuperação de pagamento (toque pós-vencimento) =====
// O N8N chama quando o lead quer finalizar e o link antigo pode ter expirado.
// Consulta a cobrança no Asaas e devolve o link/QR ATUAL (a página de fatura do
// Asaas continua pagável mesmo após o vencimento). Público + token.
app.post("/cobranca/regenerar", async (req, res) => {
  if (!N8N_WEBHOOK_TOKEN || req.headers["x-banneg-token"] !== N8N_WEBHOOK_TOKEN) {
    return res.status(403).json({ erro: "token inválido" });
  }
  const cobrancaId = (req.body?.cobranca_id || "").toString().trim();
  if (!cobrancaId) return res.status(400).json({ erro: "informe cobranca_id" });
  try {
    const pay = await asaas.getPayment(cobrancaId);
    if (!pay || !pay.id) return res.status(404).json({ erro: "cobrança não encontrada" });
    const paga = PAGO.has(pay.status);
    let pixCopiaECola = null;
    if (!paga && pay.billingType === "PIX") {
      try { const qr = await asaas.getPixQrCode(pay.id); pixCopiaECola = qr?.payload || null; } catch { /* opcional */ }
    }
    // mantém o espelho local em dia (status/vencimento podem ter mudado)
    const vendaId = db.prepare("SELECT venda_id FROM cobrancas WHERE asaas_payment_id=?").get(pay.id)?.venda_id ?? null;
    if (vendaId) upsertCobranca(pay, vendaId);
    logEvento("cobranca_regenerada", vendaId ?? cobrancaId, { status: pay.status, paga });
    res.json({
      ok: true,
      cobranca_id: pay.id,
      paga, // true = já foi paga; o N8N deve parar o toque
      status: pay.status,
      billing_type: pay.billingType,
      valor: pay.value,
      vencimento: pay.dueDate || null,
      link_pagamento: pay.invoiceUrl || null,
      pixCopiaECola,
    });
  } catch (e) {
    logEvento("cobranca_regenerar_erro", cobrancaId, { erro: e.message });
    res.status(502).json({ erro: "falha ao consultar a cobrança no Asaas" });
  }
});

// =====================================================================
//  Nível 2 — Base de disparo no banco + Funil/ROI
//  A lista de disparo mora aqui (junto das vendas). O N8N lê pendentes,
//  grava status e marca engajamento; o dashboard cruza tudo e calcula ROI.
//  Atribuição de venda ao disparo: o link de checkout carrega ?lead= (vira
//  external_id) e a venda guarda telefone — casamos por qualquer um dos dois.
// =====================================================================

// Normaliza telefone para 55 + DDD + número (só dígitos).
function normTel(raw) {
  const d = onlyDigits(raw);
  if (!d) return null;
  if (d.length === 10 || d.length === 11) return "55" + d; // sem DDI -> acrescenta
  return d; // já com DDI (12/13) ou formato fora do padrão
}
const telValido = (t) => !!t && t.length >= 12 && t.length <= 13;

// ---- N8N: ler pendentes (marca como 'processando' para não reenviar) ----
app.post("/api/disparo-contatos/pendentes", (req, res) => {
  if (!tokenOk(req)) return res.status(403).json({ erro: "token inválido" });
  const limite = Math.min(Math.max(Number(req.body?.limite) || 50, 1), 500);
  const camp = req.body?.campanha_id ? Number(req.body.campanha_id) : null;
  const sel = db.prepare(
    `SELECT id, telefone, nome, imagem_url, campanha_id FROM disparo_contatos
     WHERE status='nao_enviado'${camp ? " AND campanha_id=?" : ""} ORDER BY id LIMIT ?`
  );
  const rows = camp ? sel.all(camp, limite) : sel.all(limite);
  if (rows.length) {
    const marca = db.prepare("UPDATE disparo_contatos SET status='processando' WHERE id=?");
    for (const r of rows) marca.run(r.id);
  }
  res.json({ ok: true, contatos: rows });
});

// ---- N8N: gravar resultado do envio (um item ou lote em 'itens') ----
const STATUS_DISPARO = new Set(["enviado", "falha", "optout", "nao_enviado"]);
function aplicarStatusContato(item) {
  const status = (item?.status || "").toString().trim();
  if (!STATUS_DISPARO.has(status)) return { erro: "status inválido" };
  let row = null;
  if (item.id) row = db.prepare("SELECT id FROM disparo_contatos WHERE id=?").get(Number(item.id));
  else if (item.telefone) {
    const tel = normTel(item.telefone);
    row = tel ? db.prepare("SELECT id FROM disparo_contatos WHERE telefone=?").get(tel) : null;
  }
  if (!row) return { erro: "contato não encontrado" };
  db.prepare(
    `UPDATE disparo_contatos SET status=?, erro=?,
       enviado_em=${status === "enviado" ? "COALESCE(enviado_em, datetime('now'))" : "enviado_em"}
     WHERE id=?`
  ).run(status, item.erro || null, row.id);
  return { ok: true, id: row.id, status };
}
app.post("/api/disparo-contatos/status", (req, res) => {
  if (!tokenOk(req)) return res.status(403).json({ erro: "token inválido" });
  const b = req.body || {};
  if (Array.isArray(b.itens)) {
    const resultados = b.itens.map(aplicarStatusContato);
    return res.json({ ok: true, resultados });
  }
  const r = aplicarStatusContato(b);
  if (r.erro) return res.status(r.erro === "contato não encontrado" ? 404 : 400).json(r);
  res.json(r);
});

// ---- N8N: marcar engajamento (o lead do disparo respondeu) ----
app.post("/api/disparo-contatos/respondeu", (req, res) => {
  if (!tokenOk(req)) return res.status(403).json({ erro: "token inválido" });
  const b = req.body || {};
  let tel = b.telefone ? normTel(b.telefone) : null;
  if (!tel && b.external_id) tel = normTel(String(b.external_id).split("@")[0]);
  if (!tel) return res.status(400).json({ erro: "informe telefone ou external_id" });
  const info = db.prepare(
    "UPDATE disparo_contatos SET respondeu_em=COALESCE(respondeu_em, datetime('now')) WHERE telefone=?"
  ).run(tel);
  res.json({ ok: true, telefone: tel, encontrado: info.changes > 0 });
});

// ---- Dashboard: importar contatos (cola a lista; substitui o "colar na planilha") ----
app.post("/api/disparo-contatos/importar", (req, res) => {
  const b = req.body || {};
  const campanha_id = b.campanha_id ? Number(b.campanha_id) : null;
  if (campanha_id && !db.prepare("SELECT 1 FROM campanhas WHERE id=?").get(campanha_id)) {
    return res.status(400).json({ erro: "Campanha inexistente." });
  }
  let lista = [];
  if (Array.isArray(b.contatos)) {
    lista = b.contatos.map((c) => ({ telefone: c.telefone, nome: c.nome, imagem_url: c.imagem_url }));
  } else if (typeof b.texto === "string") {
    // uma linha por contato: aceita "telefone; nome", "nome, telefone", ou só o telefone
    lista = b.texto.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((linha) => {
      const parts = linha.split(/[;,\t]+/).map((s) => s.trim()).filter(Boolean);
      let telefone = null; const nomeParts = [];
      for (const p of parts) {
        if (!telefone && onlyDigits(p).length >= 8) telefone = p;
        else nomeParts.push(p);
      }
      if (!telefone && parts.length === 1) telefone = parts[0];
      return { telefone, nome: nomeParts.join(" ") || null };
    });
  } else {
    return res.status(400).json({ erro: "Envie 'texto' (uma linha por contato) ou 'contatos' (array)." });
  }

  const ins = db.prepare(
    `INSERT INTO disparo_contatos (telefone, nome, imagem_url, campanha_id)
     VALUES (?,?,?,?) ON CONFLICT(telefone) DO NOTHING`
  );
  let importados = 0, duplicados = 0, invalidos = 0;
  for (const c of lista) {
    const tel = normTel(c.telefone);
    if (!telValido(tel)) { invalidos++; continue; }
    const info = ins.run(tel, c.nome || null, c.imagem_url || null, campanha_id);
    if (info.changes > 0) importados++; else duplicados++;
  }
  logEvento("disparo_contatos_importados", campanha_id, { importados, duplicados, invalidos, por: req.usuario?.nome });
  res.json({ ok: true, importados, duplicados, invalidos, total: lista.length });
});

// ---- Campanhas (CRUD leve para o ROI) ----
app.get("/api/campanhas", (req, res) => {
  res.json(db.prepare("SELECT id, nome, custo, criado_em FROM campanhas ORDER BY id DESC").all());
});
app.post("/api/campanhas", (req, res) => {
  const nome = (req.body?.nome || "").toString().trim();
  if (!nome) return res.status(400).json({ erro: "Informe o nome da campanha." });
  const custo = Number(req.body?.custo) || 0;
  const info = db.prepare("INSERT INTO campanhas (nome, custo) VALUES (?,?)").run(nome, custo);
  const id = Number(info.lastInsertRowid);
  logEvento("campanha_criada", id, { nome, custo, por: req.usuario?.nome });
  res.json({ ok: true, id });
});
app.post("/api/campanhas/:id", (req, res) => {
  const id = Number(req.params.id);
  const c = db.prepare("SELECT * FROM campanhas WHERE id=?").get(id);
  if (!c) return res.status(404).json({ erro: "Campanha não encontrada." });
  const nome = req.body?.nome != null ? String(req.body.nome).trim() : c.nome;
  const custo = req.body?.custo != null ? (Number(req.body.custo) || 0) : c.custo;
  db.prepare("UPDATE campanhas SET nome=?, custo=? WHERE id=?").run(nome, custo, id);
  logEvento("campanha_editada", id, { nome, custo, por: req.usuario?.nome });
  res.json({ ok: true });
});

// ---- Dashboard: detalhe da campanha (contatos + resumo por status) ----
// Dados já existem na `disparo_contatos`; aqui só expomos/editamos (nenhuma mudança no N8N).
// id numérico = campanha; id=0 = contatos "sem campanha" (campanha_id IS NULL).
const STATUS_FILTRO = new Set(["nao_enviado", "processando", "enviado", "falha", "optout"]);
app.get("/api/campanhas/:id/contatos", (req, res) => {
  const id = Number(req.params.id);
  const semCamp = id === 0;
  let campanha = { id: 0, nome: "Sem campanha", custo: 0 };
  if (!semCamp) {
    campanha = db.prepare("SELECT id, nome, custo FROM campanhas WHERE id=?").get(id);
    if (!campanha) return res.status(404).json({ erro: "Campanha não encontrada." });
  }
  const where = semCamp ? "campanha_id IS NULL" : "campanha_id=?";
  const base = semCamp ? [] : [id];
  const resumo = db.prepare(`
    SELECT
      COUNT(*)                   AS total,
      SUM(status='nao_enviado')  AS nao_enviado,
      SUM(status='processando')  AS processando,
      SUM(status='enviado')      AS enviado,
      SUM(status='falha')        AS falha,
      SUM(status='optout')       AS optout
    FROM disparo_contatos WHERE ${where}
  `).get(...base);
  const status = (req.query.status || "").toString().trim();
  const filtro = STATUS_FILTRO.has(status) ? " AND status=?" : "";
  const contatos = db.prepare(
    `SELECT id, nome, telefone, status, enviado_em, respondeu_em
     FROM disparo_contatos WHERE ${where}${filtro} ORDER BY id DESC LIMIT 1000`
  ).all(...base, ...(filtro ? [status] : []));
  res.json({
    campanha,
    resumo: {
      total: resumo.total || 0, nao_enviado: resumo.nao_enviado || 0,
      processando: resumo.processando || 0, enviado: resumo.enviado || 0,
      falha: resumo.falha || 0, optout: resumo.optout || 0,
    },
    contatos,
  });
});

// ---- Dashboard: adicionar um contato avulso na campanha (sem reimportar a lista) ----
app.post("/api/campanhas/:id/contatos", (req, res) => {
  const id = Number(req.params.id);
  const campanha_id = id === 0 ? null : id;
  if (campanha_id && !db.prepare("SELECT 1 FROM campanhas WHERE id=?").get(campanha_id)) {
    return res.status(404).json({ erro: "Campanha não encontrada." });
  }
  const tel = normTel(req.body?.telefone);
  if (!telValido(tel)) return res.status(400).json({ erro: "Telefone inválido (informe com DDD)." });
  const nome = (req.body?.nome || "").toString().trim() || null;
  const info = db.prepare(
    `INSERT INTO disparo_contatos (telefone, nome, campanha_id)
     VALUES (?,?,?) ON CONFLICT(telefone) DO NOTHING`
  ).run(tel, nome, campanha_id);
  if (info.changes === 0) return res.status(409).json({ erro: "Esse telefone já está na base (em alguma campanha)." });
  logEvento("disparo_contato_adicionado", campanha_id, { telefone: tel, por: req.usuario?.nome });
  res.json({ ok: true, id: Number(info.lastInsertRowid) });
});

// ---- Dashboard: remover um contato da base ----
app.delete("/api/disparo-contatos/:id", (req, res) => {
  const id = Number(req.params.id);
  const info = db.prepare("DELETE FROM disparo_contatos WHERE id=?").run(id);
  if (info.changes === 0) return res.status(404).json({ erro: "Contato não encontrado." });
  logEvento("disparo_contato_removido", id, { por: req.usuario?.nome });
  res.json({ ok: true });
});

// ---- Dashboard: resetar status (destrava 'processando' preso -> volta pra fila) ----
app.post("/api/disparo-contatos/:id/reset", (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare("SELECT id FROM disparo_contatos WHERE id=?").get(id);
  if (!row) return res.status(404).json({ erro: "Contato não encontrado." });
  db.prepare(
    "UPDATE disparo_contatos SET status='nao_enviado', erro=NULL, enviado_em=NULL WHERE id=?"
  ).run(id);
  logEvento("disparo_contato_reset", id, { por: req.usuario?.nome });
  res.json({ ok: true });
});

// ---- Funil / ROI (o coração do Nível 2) ----
// Uma venda é atribuída a um contato enviado quando o telefone casa (venda ou
// external_id do lead) e a venda é posterior ao envio.
const COND_ATRIBUICAO = `
  v.excluida=0 AND EXISTS (
    SELECT 1 FROM disparo_contatos ct
    WHERE ct.status='enviado' AND ct.enviado_em IS NOT NULL
      AND v.created_at >= ct.enviado_em
      AND (
        ('55' || COALESCE(v.titular_ddd,'') || COALESCE(v.titular_telefone,'')) = ct.telefone
        OR v.external_id = ct.telefone
        OR v.external_id LIKE ct.telefone || '@%'
      )
      {CAMP}
  )`;
const r2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;
function roiRaw(camp) {
  const cc = camp == null ? "" : " AND campanha_id=?";
  const ac = camp == null ? [] : [camp];
  const enviados = db.prepare(`SELECT COUNT(*) n FROM disparo_contatos WHERE status='enviado'${cc}`).get(...ac)?.n ?? 0;
  const retornaram = db.prepare(`SELECT COUNT(*) n FROM disparo_contatos WHERE respondeu_em IS NOT NULL${cc}`).get(...ac)?.n ?? 0;
  const sql = `SELECT COUNT(*) vendas, COALESCE(SUM(valor),0) receita FROM (
      SELECT v.id, v.valor FROM vendas v WHERE ${COND_ATRIBUICAO.replace("{CAMP}", camp == null ? "" : "AND ct.campanha_id=?")}
    )`;
  const vrow = db.prepare(sql).get(...ac);
  return { enviados, retornaram, vendas: vrow.vendas, receita: vrow.receita };
}
function roiMetrics(base, custo) {
  const { enviados, retornaram, vendas, receita } = base;
  const ticket = vendas ? receita / vendas : 0;
  return {
    enviados, retornaram, vendas,
    receita: r2(receita), custo: r2(custo),
    taxa_retorno: enviados ? r2((retornaram / enviados) * 100) : 0,   // %
    taxa_conversao: enviados ? r2((vendas / enviados) * 100) : 0,     // %
    ticket_medio: r2(ticket),
    cac: vendas ? r2(custo / vendas) : null,
    ponto_equilibrio: ticket ? Math.ceil(custo / ticket) : null,     // nº de vendas p/ empatar
    roi: custo ? r2(((receita - custo) / custo) * 100) : null,       // %
  };
}
app.get("/api/roi", (req, res) => {
  const camps = db.prepare("SELECT id, nome, custo, criado_em FROM campanhas ORDER BY id DESC").all();
  const campanhas = camps.map((c) => ({
    id: c.id, nome: c.nome, criado_em: c.criado_em, ...roiMetrics(roiRaw(c.id), c.custo),
  }));
  const custoTotal = camps.reduce((s, c) => s + (c.custo || 0), 0);
  const geral = roiMetrics(roiRaw(null), custoTotal);
  const semCampanha = db.prepare("SELECT COUNT(*) n FROM disparo_contatos WHERE campanha_id IS NULL").get().n;
  res.json({ geral, campanhas, semCampanha });
});

const onlyDigits = (s) => String(s || "").replace(/\D/g, "");
const toYmd = (s) => String(s || "").replace(/-/g, ""); // 2024-01-31 -> 20240131

// ---- mapeamento de status Asaas -> status interno ----
function mapPagamento(asaasStatus) {
  switch (asaasStatus) {
    case "CONFIRMED":
      return "confirmado";
    case "RECEIVED":
    case "RECEIVED_IN_CASH":
      return "recebido";
    case "OVERDUE":
      return "vencido";
    case "REFUNDED":
    case "REFUND_REQUESTED":
      return "estornado";
    default:
      return "aguardando";
  }
}
const PAGO = new Set(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]);

// ---- consultas reutilizáveis ----
const qVenda = db.prepare("SELECT * FROM vendas WHERE id = ?");
const qDeps = db.prepare("SELECT * FROM dependentes WHERE venda_id = ? ORDER BY id");
const touchVenda = db.prepare("UPDATE vendas SET updated_at = datetime('now') WHERE id = ?");

// =====================================================================
//  Metadados (planos e domínios) para o front-end
// =====================================================================
app.get("/api/meta", (req, res) => {
  res.json({
    planos: PLANOS,
    formasPagamento: FORMAS_PAGAMENTO,
    pme: { faixas: FAIXAS_PME, limiteCotacao: PME_LIMITE_COTACAO },
    graus: GRAUS_PARENTESCO,
    estadosCivis: ESTADOS_CIVIS,
    sexos: SEXOS,
    billingTypes: BILLING_TYPES,
    motivosBloqueio: MOTIVOS_BLOQUEIO,
    asaasConfigurado: asaas.configured,
    protheus: protheusConfig(),
    autoBloquearVencido: AUTO_BLOQUEAR_VENCIDO,
    ultimaSync,
    syncIntervaloMin: SYNC_MIN,
  });
});

// =====================================================================
//  Criação de venda PESSOA FÍSICA (reutilizada pela tela interna e pelo autocadastro)
// =====================================================================
const httpErro = (status, msg) => Object.assign(new Error(msg), { status });

async function criarVendaPF(b, vendedorNome) {
  const plano = getPlano(b.tipo_plano);
  if (!plano) throw httpErro(400, "Plano inválido.");

  const titular = b.titular || {};
  if (!titular.nome || !onlyDigits(titular.cpf)) throw httpErro(400, "Informe nome e CPF do titular.");

  const dependentes = Array.isArray(b.dependentes) ? b.dependentes : [];
  if (dependentes.length > plano.maxDependentes) {
    throw httpErro(400, `O plano ${plano.nome} permite no máximo ${plano.maxDependentes} dependente(s).`);
  }

  // Validação de nome (padrão ANS) — reduz rejeição do protocolo na Medicar
  const errNome = validarNomeANS(titular.nome);
  if (errNome) throw httpErro(400, `Titular: ${errNome}`);
  for (const d of dependentes) {
    const e = validarNomeANS(d.nome);
    if (e) throw httpErro(400, `Dependente "${d.nome || ""}": ${e}`);
    // A operadora (Medicar) exige CPF de todos os beneficiários, inclusive menores.
    if (onlyDigits(d.cpf).length !== 11)
      throw httpErro(400, `Dependente "${d.nome || ""}": CPF obrigatório (11 dígitos). A operadora exige CPF de todos os beneficiários, inclusive menores.`);
  }

  // Idempotência por externalId
  const externalId = (b.externalId || "").toString().trim() || null;
  if (externalId) {
    const ex = db.prepare("SELECT * FROM vendas WHERE external_id=?").get(externalId);
    if (ex) {
      return { ok: true, jaExistia: true, venda_id: ex.id, externalId,
        paymentLink: ex.primeira_cobranca_url, valor: ex.valor, status_pagamento: ex.status_pagamento };
    }
  }

  const billingType = FORMAS_PAGAMENTO[b.billingType] ? b.billingType : "CREDIT_CARD"; // cartão | pix | boleto
  const qtdVidas = 1 + dependentes.length;
  const valor = calcularValor(plano.id, billingType, qtdVidas);
  if (valor == null) throw httpErro(400, "Não foi possível calcular o valor para este plano.");

  const info = db.prepare(
    `INSERT INTO vendas
       (tipo_plano, valor, billing_type, titular_nome, titular_cpf, titular_nascimento,
        titular_sexo, titular_estciv, titular_mae, titular_email, titular_ddd, titular_telefone, vendedor, external_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    plano.id, valor, billingType, titular.nome.trim(), onlyDigits(titular.cpf), toYmd(titular.nascimento),
    titular.sexo || null, titular.estciv || null, titular.mae || null, titular.email || null,
    onlyDigits(titular.ddd) || null, onlyDigits(titular.telefone) || null, vendedorNome || null, externalId
  );
  const vendaId = Number(info.lastInsertRowid);

  const insDep = db.prepare(
    `INSERT INTO dependentes (venda_id, nome, cpf, nascimento, sexo, estciv, grau_parentesco, mae) VALUES (?,?,?,?,?,?,?,?)`
  );
  for (const d of dependentes) {
    insDep.run(vendaId, (d.nome || "").trim(), onlyDigits(d.cpf) || null, toYmd(d.nascimento),
      d.sexo || null, d.estciv || null, d.grau || "11", d.mae || null);
  }

  const mobile = titular.ddd && titular.telefone ? onlyDigits(titular.ddd) + onlyDigits(titular.telefone) : undefined;
  const customer = await asaas.createCustomer({
    name: titular.nome.trim(), cpfCnpj: onlyDigits(titular.cpf), email: titular.email,
    mobilePhone: mobile, externalReference: `venda:${vendaId}`,
  });
  const nextDueDate = new Date().toISOString().slice(0, 10);
  const subscription = await asaas.createSubscription({
    customer: customer.id, billingType, value: valor, nextDueDate, cycle: "MONTHLY",
    description: `Banneg Telemedicina - ${plano.nome} (${qtdVidas} vida${qtdVidas > 1 ? "s" : ""})`,
    externalReference: `venda:${vendaId}`,
  });

  let invoiceUrl = null, pixCopiaECola = null, primeiraCobranca = null;
  try {
    const pays = await asaas.getSubscriptionPayments(subscription.id);
    const first = pays?.data?.[0];
    if (first) {
      primeiraCobranca = first;
      invoiceUrl = first.invoiceUrl || null;
      upsertCobranca(first, vendaId);
      if (billingType === "PIX") { try { const qr = await asaas.getPixQrCode(first.id); pixCopiaECola = qr?.payload || null; } catch { /* opcional */ } }
    }
  } catch (e) { logEvento("asaas_payments_erro", vendaId, { erro: e.message }); }

  db.prepare(
    `UPDATE vendas SET asaas_customer_id=?, asaas_subscription_id=?, primeira_cobranca_url=?, updated_at=datetime('now') WHERE id=?`
  ).run(customer.id, subscription.id, invoiceUrl, vendaId);
  logEvento("venda_criada", vendaId, { customer: customer.id, subscription: subscription.id, externalId, origem: vendedorNome });

  // Recuperação de pagamento: avisa o N8N que a cobrança foi gerada e ainda NÃO foi paga
  // (Pix/boleto/cartão não pago na hora). Dispara em background — não atrasa o checkout.
  if (primeiraCobranca && !PAGO.has(primeiraCobranca.status)) {
    const vendaRow = qVenda.get(vendaId);
    notificarN8N(vendaRow, "cobranca_gerada", {
      plano: plano.id,
      cobranca_id: primeiraCobranca.id,
      link_pagamento: invoiceUrl,
      vencimento: primeiraCobranca.dueDate || null,
      created_at: vendaRow.created_at,
    }).catch(() => {});
  }

  return { ok: true, venda_id: vendaId, externalId, paymentLink: invoiceUrl, pixCopiaECola, valor,
    plano: plano.nome, billingType, qtdVidas, customer: customer.id, subscription: subscription.id };
}

// Tela interna (sessão ou chave de API): PF ou empresa
app.post("/api/vendas", async (req, res) => {
  if (req.body?.tipo_plano === "empresa" || req.body?.tipo_pessoa === "juridica") {
    return criarVendaEmpresa(req, res);
  }
  try {
    const r = await criarVendaPF(req.body || {}, req.body?.vendedor || req.usuario?.nome);
    res.json(r);
  } catch (e) {
    if (!e.status) console.error("Erro ao criar venda:", e);
    res.status(e.status || 500).json({ erro: e.message });
  }
});

// Autocadastro PÚBLICO (o cliente preenche e paga pelo link que a IA envia). Só pessoa física.
app.post("/api/checkout", async (req, res) => {
  const b = req.body || {};
  if (b.tipo_plano === "empresa" || b.tipo_pessoa === "juridica") {
    return res.status(400).json({ erro: "Autocadastro disponível apenas para planos Individual e Familiar." });
  }
  if (!b.consentimento) {
    return res.status(400).json({ erro: "É necessário aceitar o uso dos dados para a contratação." });
  }
  try {
    const r = await criarVendaPF(b, "autocadastro");
    res.json(r);
  } catch (e) {
    if (!e.status) console.error("Erro no autocadastro:", e);
    res.status(e.status || 500).json({ erro: e.message });
  }
});

// Metadados públicos para a página de autocadastro (sem dados sensíveis)
app.get("/api/checkout/meta", (req, res) => {
  res.json({ planos: PLANOS, formasPagamento: FORMAS_PAGAMENTO, sexos: SEXOS, estadosCivis: ESTADOS_CIVIS, graus: GRAUS_PARENTESCO });
});

// =====================================================================
//  Nova venda EMPRESA (PME): CNPJ + lista de vidas, preço por faixa
// =====================================================================
async function criarVendaEmpresa(req, res) {
  try {
    const b = req.body || {};
    const empresa = b.empresa || {};
    const razao = (empresa.razao_social || "").trim();
    const cnpj = onlyDigits(empresa.cnpj);
    if (!razao || cnpj.length !== 14) {
      return res.status(400).json({ erro: "Informe a razão social e um CNPJ válido (14 dígitos)." });
    }

    const vidas = (Array.isArray(b.vidas) ? b.vidas : []).filter((v) => v && (v.nome || "").trim());
    if (!vidas.length) return res.status(400).json({ erro: "Adicione ao menos uma vida (colaborador)." });

    // Validação de nome (padrão ANS) de cada vida
    for (const v of vidas) {
      const e = validarNomeANS(v.nome);
      if (e) return res.status(400).json({ erro: `Vida "${v.nome || ""}": ${e}` });
    }

    // Idempotência por externalId
    const externalId = (b.externalId || "").toString().trim() || null;
    if (externalId) {
      const ex = db.prepare("SELECT * FROM vendas WHERE external_id=?").get(externalId);
      if (ex) {
        return res.json({
          ok: true, jaExistia: true, venda_id: ex.id, externalId,
          paymentLink: ex.primeira_cobranca_url, valor: ex.valor, status_pagamento: ex.status_pagamento,
        });
      }
    }

    const billingType = FORMAS_PAGAMENTO[b.billingType] ? b.billingType : "CREDIT_CARD"; // cartão | pix | boleto
    const qtdVidas = vidas.length;
    const porVida = precoPorVidaPME(qtdVidas);
    const cotacao = porVida == null; // acima de 100 vidas
    const valor = cotacao ? 0 : calcularValorEmpresa(qtdVidas);

    // grava a venda
    const info = db.prepare(
      `INSERT INTO vendas
        (tipo_plano, tipo_pessoa, valor, billing_type, titular_nome, titular_cpf,
         razao_social, cnpj, qtd_vidas, titular_email, titular_ddd, titular_telefone,
         status_pagamento, vendedor, external_id)
       VALUES ('empresa','juridica',?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      valor, billingType, razao, cnpj, razao, cnpj, qtdVidas,
      empresa.email || null, onlyDigits(empresa.ddd) || null, onlyDigits(empresa.telefone) || null,
      cotacao ? "cotacao" : "aguardando",
      b.vendedor || req.usuario?.nome || null,
      externalId
    );
    const vendaId = Number(info.lastInsertRowid);

    const insVida = db.prepare(
      `INSERT INTO dependentes (venda_id, nome, cpf, nascimento, sexo, estciv, grau_parentesco, mae)
       VALUES (?,?,?,?,?,?, '00', ?)`
    );
    for (const v of vidas) {
      insVida.run(vendaId, (v.nome || "").trim(), onlyDigits(v.cpf) || null, toYmd(v.nascimento),
        v.sexo || null, v.estciv || null, v.mae || null);
    }

    // acima de 100 vidas: sem cobrança automática — encaminhar ao consultor
    if (cotacao) {
      logEvento("venda_empresa_cotacao", vendaId, { qtdVidas, razao });
      return res.json({
        ok: true, venda_id: vendaId, externalId, cotacao: true, qtdVidas,
        mensagem: `Acima de ${PME_LIMITE_COTACAO} vidas: encaminhe ao consultor para cotação. A venda foi registrada sem cobrança.`,
      });
    }

    // Asaas: cliente PJ + assinatura
    const mobile = empresa.ddd && empresa.telefone ? onlyDigits(empresa.ddd) + onlyDigits(empresa.telefone) : undefined;
    const customer = await asaas.createCustomer({
      name: razao, cpfCnpj: cnpj, company: razao, email: empresa.email, mobilePhone: mobile,
      externalReference: `venda:${vendaId}`,
    });
    const nextDueDate = new Date().toISOString().slice(0, 10);
    const subscription = await asaas.createSubscription({
      customer: customer.id, billingType, value: valor, nextDueDate, cycle: "MONTHLY",
      description: `Banneg Telemedicina - Empresa (${qtdVidas} vidas)`,
      externalReference: `venda:${vendaId}`,
    });

    let invoiceUrl = null, pixCopiaECola = null;
    try {
      const pays = await asaas.getSubscriptionPayments(subscription.id);
      const first = pays?.data?.[0];
      if (first) {
        invoiceUrl = first.invoiceUrl || null;
        upsertCobranca(first, vendaId);
        if (billingType === "PIX") {
          try { const qr = await asaas.getPixQrCode(first.id); pixCopiaECola = qr?.payload || null; } catch { /* opcional */ }
        }
      }
    } catch (e) { logEvento("asaas_payments_erro", vendaId, { erro: e.message }); }

    db.prepare(
      `UPDATE vendas SET asaas_customer_id=?, asaas_subscription_id=?, primeira_cobranca_url=?, updated_at=datetime('now') WHERE id=?`
    ).run(customer.id, subscription.id, invoiceUrl, vendaId);

    logEvento("venda_empresa_criada", vendaId, { customer: customer.id, subscription: subscription.id, qtdVidas, porVida, valor, externalId });
    res.json({ ok: true, venda_id: vendaId, externalId, paymentLink: invoiceUrl, pixCopiaECola, customer: customer.id, subscription: subscription.id, qtdVidas, porVida, valor });
  } catch (e) {
    console.error("Erro ao criar venda de empresa:", e);
    res.status(500).json({ erro: e.message });
  }
}

// upsert de cobrança a partir do objeto payment do Asaas
const insCobranca = db.prepare(
  `INSERT INTO cobrancas (venda_id, asaas_payment_id, value, status, billing_type, due_date, payment_date, invoice_url)
   VALUES (?,?,?,?,?,?,?,?)
   ON CONFLICT(asaas_payment_id) DO UPDATE SET
     status=excluded.status, value=excluded.value, billing_type=excluded.billing_type,
     due_date=excluded.due_date, payment_date=excluded.payment_date,
     invoice_url=excluded.invoice_url, updated_at=datetime('now')`
);
function upsertCobranca(p, vendaId) {
  insCobranca.run(
    vendaId ?? null,
    p.id,
    p.value ?? null,
    p.status ?? null,
    p.billingType ?? null,
    p.dueDate ?? null,
    p.paymentDate || p.clientPaymentDate || null,
    p.invoiceUrl ?? null
  );
}

// Callback para o N8N (fire-and-forget) a cada mudança relevante da venda.
async function notificarN8N(venda, evento, extra = {}) {
  // Roteia por evento: recuperação vai para um webhook separado; o resto, para o pós-venda.
  const url = evento === "cobranca_gerada" ? N8N_WEBHOOK_COBRANCA_URL : N8N_WEBHOOK_URL;
  if (!url || !venda) return false;
  const pf = venda.tipo_pessoa !== "juridica";
  const acesso = pf
    ? {
        portal: "Telemedicina Medicar (app ou site)",
        login: venda.titular_cpf,
        senhaInicial: venda.titular_cpf,
        instrucao: "No primeiro acesso use o CPF (só números) como login e senha; depois cadastre uma nova senha.",
      }
    : {
        portal: "Telemedicina Medicar (app ou site)",
        instrucao: "Cada colaborador acessa com o próprio CPF (só números) como login e senha no primeiro acesso.",
      };
  // Telefone para o N8N casar com a chave de follow-up (followup:<numero>@s.whatsapp.net)
  const dddDigits = onlyDigits(venda.titular_ddd || "");
  const telDigits = onlyDigits(venda.titular_telefone || "");
  const telefoneLocal = dddDigits && telDigits ? dddDigits + telDigits : null; // ex: 11987654321
  const whatsapp = telefoneLocal ? "55" + telefoneLocal : null; // ex: 5511987654321
  const payload = {
    evento,
    venda_id: venda.id,
    externalId: venda.external_id || null,
    tipo_pessoa: venda.tipo_pessoa,
    tipo_plano: venda.tipo_plano,
    titular_nome: venda.titular_nome,
    razao_social: venda.razao_social || null,
    documento: pf ? venda.titular_cpf : venda.cnpj,
    email: venda.titular_email || null,
    telefone: telefoneLocal,
    whatsapp,
    valor: venda.valor,
    status_pagamento: venda.status_pagamento,
    status_liberacao: venda.status_liberacao,
    protheus_matric: venda.protheus_matric || null,
    acesso,
    ...extra,
    ts: new Date().toISOString(),
  };
  try {
    const headers = { "Content-Type": "application/json" };
    if (N8N_WEBHOOK_TOKEN) headers["x-banneg-token"] = N8N_WEBHOOK_TOKEN;
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    logEvento(resp.ok ? "n8n_callback" : "n8n_callback_falha", venda.id, { evento, status: resp.status });
    return resp.ok;
  } catch (e) {
    logEvento("n8n_callback_erro", venda.id, { evento, erro: e.message });
    return false;
  }
}

// =====================================================================
//  Listagens e dashboard
// =====================================================================
app.get("/api/vendas", (req, res) => {
  const vendas = db
    .prepare(
      `SELECT v.*,
        (SELECT COUNT(*) FROM dependentes d WHERE d.venda_id=v.id) AS qtd_dependentes
       FROM vendas v WHERE v.excluida=0 ORDER BY v.id DESC`
    )
    .all();
  res.json(vendas);
});

app.get("/api/vendas/:id", (req, res) => {
  const venda = qVenda.get(Number(req.params.id));
  if (!venda) return res.status(404).json({ erro: "Venda não encontrada." });
  const dependentes = qDeps.all(venda.id);
  const cobrancas = db.prepare("SELECT * FROM cobrancas WHERE venda_id=? ORDER BY id DESC").all(venda.id);
  res.json({ ...venda, dependentes, cobrancas });
});

app.get("/api/cobrancas", (req, res) => {
  const rows = db
    .prepare(
      `SELECT c.*, v.titular_nome, v.tipo_plano
       FROM cobrancas c LEFT JOIN vendas v ON v.id=c.venda_id
       ORDER BY c.due_date DESC, c.id DESC LIMIT 500`
    )
    .all();
  res.json(rows);
});

app.get("/api/dashboard", (req, res) => {
  const num = (sql, ...args) => db.prepare(sql).get(...args)?.n ?? 0;
  const val = (sql, ...args) => db.prepare(sql).get(...args)?.n ?? 0;
  const hoje = new Date().toISOString().slice(0, 10);
  const mesAtual = hoje.slice(0, 7); // YYYY-MM

  // período (padrão: mês atual)
  const de = (req.query.de || `${mesAtual}-01`).slice(0, 10);
  const ate = (req.query.ate || hoje).slice(0, 10);

  const vendasNoPeriodo = num("SELECT COUNT(*) n FROM vendas WHERE excluida=0 AND date(created_at) BETWEEN ? AND ?", de, ate);
  const recebidoNoPeriodo = val(
    `SELECT COALESCE(SUM(value),0) n FROM cobrancas
     WHERE status IN ('RECEIVED','CONFIRMED','RECEIVED_IN_CASH')
       AND date(COALESCE(payment_date, due_date)) BETWEEN ? AND ?`, de, ate);
  const canceladosNoPeriodo = num(
    "SELECT COUNT(*) n FROM vendas WHERE excluida=0 AND assinatura_cancelada_em BETWEEN ? AND ?", de, ate);
  const ticketMedio = vendasNoPeriodo
    ? Number((val("SELECT COALESCE(AVG(valor),0) n FROM vendas WHERE excluida=0 AND date(created_at) BETWEEN ? AND ?", de, ate)).toFixed(2))
    : 0;

  const totalVendas = num("SELECT COUNT(*) n FROM vendas WHERE excluida=0");
  const assinaturasAtivas = num(
    "SELECT COUNT(*) n FROM vendas WHERE excluida=0 AND asaas_subscription_id IS NOT NULL AND assinatura_status='ativa' AND bloqueado=0"
  );
  const mrr =
    db.prepare(
      "SELECT COALESCE(SUM(valor),0) n FROM vendas WHERE excluida=0 AND asaas_subscription_id IS NOT NULL AND assinatura_status='ativa' AND bloqueado=0"
    ).get()?.n ?? 0;

  const recebidoMes =
    db
      .prepare(
        `SELECT COALESCE(SUM(value),0) n FROM cobrancas
         WHERE status IN ('RECEIVED','CONFIRMED','RECEIVED_IN_CASH')
           AND substr(COALESCE(payment_date, due_date),1,7)=?`
      )
      .get(mesAtual)?.n ?? 0;

  const cobrancasPendentes = num(
    "SELECT COUNT(*) n FROM cobrancas WHERE status IN ('PENDING','AWAITING_RISK_ANALYSIS')"
  );
  const cobrancasVencidas = num("SELECT COUNT(*) n FROM cobrancas WHERE status='OVERDUE'");
  const cobrancasPagas = num(
    "SELECT COUNT(*) n FROM cobrancas WHERE status IN ('RECEIVED','CONFIRMED','RECEIVED_IN_CASH')"
  );

  const liberacoesPendentes = num(
    "SELECT COUNT(*) n FROM vendas WHERE excluida=0 AND status_pagamento IN ('confirmado','recebido') AND status_liberacao!='liberado'"
  );
  const liberados = num("SELECT COUNT(*) n FROM vendas WHERE excluida=0 AND status_liberacao='liberado'");
  const errosLiberacao = num("SELECT COUNT(*) n FROM vendas WHERE excluida=0 AND status_liberacao='erro'");

  const porPlano = db
    .prepare("SELECT tipo_plano, COUNT(*) n FROM vendas WHERE excluida=0 GROUP BY tipo_plano")
    .all();

  res.json({
    totalVendas,
    assinaturasAtivas,
    mrr,
    recebidoMes,
    cobrancasPendentes,
    cobrancasVencidas,
    cobrancasPagas,
    liberacoesPendentes,
    liberados,
    errosLiberacao,
    porPlano,
    periodo: { de, ate, vendasNoPeriodo, recebidoNoPeriodo, canceladosNoPeriodo, ticketMedio },
  });
});

// =====================================================================
//  Liberação no portal de telemedicina (Protheus)
// =====================================================================
async function executarLiberacaoEmpresa(venda, origem) {
  const vidas = qDeps.all(venda.id);
  try {
    const r = await liberarEmpresa(venda, vidas);
    const okDep = db.prepare("UPDATE dependentes SET liberado=1, protheus_erro=NULL WHERE id=?");
    const errDep = db.prepare("UPDATE dependentes SET protheus_erro=? WHERE id=?");
    let todos = true;
    for (const v of r.vidas) {
      if (v.ok) okDep.run(v.id);
      else { errDep.run(v.erro, v.id); todos = false; }
    }
    db.prepare(
      "UPDATE vendas SET status_liberacao=?, liberacao_erro=?, updated_at=datetime('now') WHERE id=?"
    ).run(todos ? "liberado" : "erro", todos ? null : "Falha ao liberar uma ou mais vidas.", venda.id);
    logEvento("liberacao_empresa", venda.id, { origem, ...r });
    await notificarN8N(
      qVenda.get(venda.id),
      todos ? "cadastro_enviado" : "erro_liberacao",
      todos
        ? { protocolo: true, vidas: r.vidas.length, obs: "Colaboradores enviados à Medicar; acesso liberado após aprovação." }
        : { erro: "Falha ao enviar o cadastro de uma ou mais vidas." }
    );
    return { ok: todos, dryRun: r.dryRun, vidas: r.vidas };
  } catch (e) {
    db.prepare("UPDATE vendas SET status_liberacao='erro', liberacao_erro=?, updated_at=datetime('now') WHERE id=?").run(e.message, venda.id);
    logEvento("liberacao_empresa_erro", venda.id, { origem, erro: e.message });
    await notificarN8N(qVenda.get(venda.id), "erro_liberacao", { erro: e.message });
    throw e;
  }
}

async function executarLiberacao(vendaId, origem) {
  const venda = qVenda.get(vendaId);
  if (!venda) throw new Error("Venda não encontrada.");
  if (venda.status_liberacao === "liberado") {
    return { jaLiberado: true, matric: venda.protheus_matric };
  }
  if (venda.tipo_pessoa === "juridica") return executarLiberacaoEmpresa(venda, origem);
  const dependentes = qDeps.all(vendaId);

  try {
    const r = await liberarVenda(venda, dependentes);

    // marca dependentes liberados
    const okDep = db.prepare("UPDATE dependentes SET liberado=1, protheus_erro=NULL WHERE id=?");
    const errDep = db.prepare("UPDATE dependentes SET protheus_erro=? WHERE id=?");
    let todosDeps = true;
    for (const d of r.dependentes) {
      if (d.ok) okDep.run(d.id);
      else {
        errDep.run(d.erro, d.id);
        todosDeps = false;
      }
    }

    const status = todosDeps ? "liberado" : "erro";
    const erro = todosDeps ? null : "Falha ao liberar um ou mais dependentes.";
    db.prepare(
      "UPDATE vendas SET status_liberacao=?, protheus_matric=?, liberacao_erro=?, updated_at=datetime('now') WHERE id=?"
    ).run(status, r.matric || null, erro, vendaId);

    logEvento("liberacao", vendaId, { origem, ...r });
    await notificarN8N(
      qVenda.get(vendaId),
      todosDeps ? "cadastro_enviado" : "erro_liberacao",
      todosDeps
        ? { protocolo: true, obs: "Cadastro enviado à Medicar; acesso liberado após aprovação (geralmente em até 1 dia útil)." }
        : { erro: "Falha ao enviar o cadastro de um ou mais beneficiários." }
    );
    return { ok: todosDeps, matric: r.matric, dryRun: r.dryRun, dependentes: r.dependentes };
  } catch (e) {
    db.prepare(
      "UPDATE vendas SET status_liberacao='erro', liberacao_erro=?, updated_at=datetime('now') WHERE id=?"
    ).run(e.message, vendaId);
    logEvento("liberacao_erro", vendaId, { origem, erro: e.message });
    await notificarN8N(qVenda.get(vendaId), "erro_liberacao", { erro: e.message });
    throw e;
  }
}

// disparo manual (botão "Liberar" / retentativa)
app.post("/api/vendas/:id/liberar", async (req, res) => {
  try {
    const r = await executarLiberacao(Number(req.params.id), "manual");
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ---- Bloqueio no portal (inadimplência / cancelamento) ----
async function executarBloqueio(vendaId, { motivo, origem, loginUser } = {}) {
  const venda = qVenda.get(vendaId);
  if (!venda) throw new Error("Venda não encontrada.");
  if (venda.bloqueado) return { jaBloqueado: true };

  // A inclusão é protocolar: a matrícula pode não existir no ato da liberação.
  // Resolve pela consulta de contrato (CPF do titular) no momento do bloqueio.
  let matric = venda.protheus_matric;
  if (!matric) matric = await obterMatricula(venda.titular_cpf);
  if (!matric) {
    throw new Error("Beneficiário ainda não está ativo na Medicar (matrícula não encontrada). Tente após a aprovação do cadastro.");
  }

  const blockDate = new Date().toISOString().slice(0, 10);
  try {
    const r = await bloquearBeneficiario({
      subscriberId: matric,
      reason: motivo || "000002",
      blockDate,
      loginUser: loginUser || venda.titular_nome,
    });
    db.prepare(
      `UPDATE vendas SET bloqueado=1, bloqueio_data=?, bloqueio_motivo=?, protheus_matric=?, bloqueio_erro=NULL,
       status_liberacao='bloqueado', updated_at=datetime('now') WHERE id=?`
    ).run(blockDate, motivo || "000002", matric, vendaId);
    logEvento("bloqueio", vendaId, { origem, motivo, ...r });
    return { ok: true, dryRun: r.dryRun, blockDate };
  } catch (e) {
    db.prepare("UPDATE vendas SET bloqueio_erro=?, updated_at=datetime('now') WHERE id=?").run(e.message, vendaId);
    logEvento("bloqueio_erro", vendaId, { origem, erro: e.message });
    throw e;
  }
}

// bloquear beneficiário no portal
app.post("/api/vendas/:id/bloquear", async (req, res) => {
  try {
    const r = await executarBloqueio(Number(req.params.id), {
      motivo: req.body?.motivo,
      origem: "manual",
      loginUser: req.usuario?.nome,
    });
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ---- Desbloqueio no portal (pagamento regularizado) ----
async function executarDesbloqueio(vendaId, { origem, loginUser } = {}) {
  const venda = qVenda.get(vendaId);
  if (!venda) throw new Error("Venda não encontrada.");
  if (!venda.bloqueado) return { naoEstavaBloqueado: true };

  let matric = venda.protheus_matric;
  if (!matric) matric = await obterMatricula(venda.titular_cpf);
  if (!matric) throw new Error("Beneficiário sem matrícula para desbloquear.");

  const data = new Date().toISOString().slice(0, 10);
  try {
    // desbloqueio usa a data do bloqueio (o cliente protheus calcula "data − 1 dia" e reason 000004)
    const r = await desbloquearBeneficiario({
      subscriberId: matric,
      blockDate: venda.bloqueio_data,
      loginUser: loginUser || venda.titular_nome,
    });
    db.prepare(
      `UPDATE vendas SET bloqueado=0, desbloqueio_em=?, protheus_matric=?, bloqueio_erro=NULL,
       status_liberacao='liberado', updated_at=datetime('now') WHERE id=?`
    ).run(data, matric, vendaId);
    logEvento("desbloqueio", vendaId, { origem, ...r });
    await notificarN8N(qVenda.get(vendaId), "desbloqueado", { origem });
    return { ok: true, dryRun: r.dryRun };
  } catch (e) {
    db.prepare("UPDATE vendas SET bloqueio_erro=?, updated_at=datetime('now') WHERE id=?").run(e.message, vendaId);
    logEvento("desbloqueio_erro", vendaId, { origem, erro: e.message });
    throw e;
  }
}

// desbloquear beneficiário no portal (manual)
app.post("/api/vendas/:id/desbloquear", async (req, res) => {
  try {
    const r = await executarDesbloqueio(Number(req.params.id), { origem: "manual", loginUser: req.usuario?.nome });
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// cancelar a assinatura no Asaas (opcionalmente bloqueando no portal)
app.post("/api/vendas/:id/cancelar", async (req, res) => {
  try {
    const vendaId = Number(req.params.id);
    const venda = qVenda.get(vendaId);
    if (!venda) return res.status(404).json({ erro: "Venda não encontrada." });

    if (venda.asaas_subscription_id) {
      try {
        await asaas.cancelSubscription(venda.asaas_subscription_id);
      } catch (e) {
        logEvento("cancelar_assinatura_erro", vendaId, { erro: e.message });
      }
    }
    db.prepare(
      "UPDATE vendas SET assinatura_status='cancelada', assinatura_cancelada_em=date('now'), updated_at=datetime('now') WHERE id=?"
    ).run(vendaId);
    logEvento("assinatura_cancelada", vendaId, { origem: "manual" });

    let bloqueio = null;
    if (req.body?.bloquear) {
      try {
        bloqueio = await executarBloqueio(vendaId, { motivo: req.body?.motivo || "000002", origem: "cancelamento" });
      } catch (e) {
        bloqueio = { erro: e.message };
      }
    }
    res.json({ ok: true, bloqueio });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// excluir (lógico) a venda — some das listas/relatórios mas FICA registrada na auditoria
app.post("/api/vendas/:id/excluir", async (req, res) => {
  try {
    if (req.usuario?.papel !== "admin")
      return res.status(403).json({ erro: "Apenas administradores podem excluir vendas." });
    const vendaId = Number(req.params.id);
    const venda = qVenda.get(vendaId);
    if (!venda) return res.status(404).json({ erro: "Venda não encontrada." });
    if (venda.excluida) return res.status(400).json({ erro: "Venda já excluída." });
    const motivo = (req.body?.motivo || "").toString().trim();
    const por = req.usuario?.nome || req.usuario?.login || null;

    // cancela a cobrança recorrente no Asaas (se ativa) para o cliente não seguir sendo cobrado
    let assinaturaCancelada = false;
    if (venda.asaas_subscription_id && venda.assinatura_status === "ativa") {
      try {
        await asaas.cancelSubscription(venda.asaas_subscription_id);
        db.prepare("UPDATE vendas SET assinatura_status='cancelada', assinatura_cancelada_em=date('now') WHERE id=?").run(vendaId);
        assinaturaCancelada = true;
      } catch (e) {
        logEvento("excluir_cancelar_assinatura_erro", vendaId, { erro: e.message });
      }
    }

    // snapshot completo na auditoria (venda + dependentes) ANTES de ocultar
    const deps = db.prepare("SELECT * FROM dependentes WHERE venda_id=?").all(vendaId);
    logEvento("venda_excluida", vendaId, {
      por, motivo: motivo || null, assinatura_cancelada: assinaturaCancelada,
      snapshot: { ...venda, assinatura_status: assinaturaCancelada ? "cancelada" : venda.assinatura_status },
      dependentes: deps,
    });

    db.prepare(
      "UPDATE vendas SET excluida=1, excluida_em=datetime('now'), excluida_por=?, excluida_motivo=?, updated_at=datetime('now') WHERE id=?"
    ).run(por, motivo || null, vendaId);

    res.json({ ok: true, assinatura_cancelada: assinaturaCancelada });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// remover um dependente da venda (ex.: menor sem CPF que a Medicar não aceita).
// A venda continua; na próxima liberação o protocolo vai sem essa pessoa.
app.delete("/api/vendas/:id/dependentes/:depId", (req, res) => {
  try {
    if (req.usuario?.papel !== "admin")
      return res.status(403).json({ erro: "Apenas administradores podem remover dependentes." });
    const vendaId = Number(req.params.id);
    const depId = Number(req.params.depId);
    const venda = qVenda.get(vendaId);
    if (!venda) return res.status(404).json({ erro: "Venda não encontrada." });
    if (venda.excluida) return res.status(400).json({ erro: "Venda excluída." });
    const dep = db.prepare("SELECT * FROM dependentes WHERE id=? AND venda_id=?").get(depId, vendaId);
    if (!dep) return res.status(404).json({ erro: "Dependente não encontrado nesta venda." });
    if (dep.liberado)
      return res.status(400).json({ erro: "Dependente já está liberado na Medicar — remova/bloqueie pelo portal, não por aqui." });

    const por = req.usuario?.nome || req.usuario?.login || null;
    logEvento("dependente_removido", vendaId, { por, snapshot: dep });
    db.prepare("DELETE FROM dependentes WHERE id=?").run(depId);

    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// adicionar um dependente a uma venda PF existente (ex.: incluir filho que agora tem CPF).
// Só grava no sistema; a inclusão na Medicar é feita depois por /incluir-dependentes.
app.post("/api/vendas/:id/dependentes", (req, res) => {
  try {
    // só grava dados (reversível); admin pelo painel ou integração (N8N/operação) pela chave de API.
    if (req.usuario?.papel !== "admin" && req.usuario?.papel !== "integracao")
      return res.status(403).json({ erro: "Sem permissão para adicionar dependentes." });
    const vendaId = Number(req.params.id);
    const venda = qVenda.get(vendaId);
    if (!venda) return res.status(404).json({ erro: "Venda não encontrada." });
    if (venda.excluida) return res.status(400).json({ erro: "Venda excluída." });
    if (venda.tipo_pessoa === "juridica")
      return res.status(400).json({ erro: "Esta venda é de empresa; use o fluxo de vidas/colaboradores." });

    const plano = getPlano(venda.tipo_plano);
    const atuais = db.prepare("SELECT COUNT(*) c FROM dependentes WHERE venda_id=?").get(vendaId).c;
    if (plano && atuais >= plano.maxDependentes)
      return res.status(400).json({ erro: `O plano ${plano.nome} permite no máximo ${plano.maxDependentes} dependente(s). Já há ${atuais}.` });

    const b = req.body || {};
    const nome = (b.nome || "").trim();
    const eNome = validarNomeANS(nome);
    if (eNome) return res.status(400).json({ erro: `Dependente: ${eNome}` });
    if (onlyDigits(b.cpf).length !== 11)
      return res.status(400).json({ erro: "CPF obrigatório (11 dígitos). A operadora exige CPF de todos os beneficiários, inclusive menores." });
    if (!b.nascimento) return res.status(400).json({ erro: "Informe a data de nascimento." });

    const info = db.prepare(
      `INSERT INTO dependentes (venda_id, nome, cpf, nascimento, sexo, estciv, grau_parentesco, mae) VALUES (?,?,?,?,?,?,?,?)`
    ).run(vendaId, nome, onlyDigits(b.cpf), toYmd(b.nascimento), b.sexo || null, b.estciv || null, b.grau || "11", (b.mae || "").trim() || null);
    const por = req.usuario?.nome || req.usuario?.login || null;
    logEvento("dependente_adicionado", vendaId, { por, dep_id: Number(info.lastInsertRowid), nome });

    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// incluir na Medicar os dependentes pendentes de uma família JÁ EXISTENTE (titular já com matrícula).
// Nunca reenvia o titular. Se o titular ainda não tem matrícula -> 409 (aguardar aprovação).
app.post("/api/vendas/:id/incluir-dependentes", async (req, res) => {
  try {
    // mesma operação que a liberação automática faz; admin pelo painel ou integração (N8N/operação).
    if (req.usuario?.papel !== "admin" && req.usuario?.papel !== "integracao")
      return res.status(403).json({ erro: "Sem permissão para incluir dependentes." });
    const vendaId = Number(req.params.id);
    const venda = qVenda.get(vendaId);
    if (!venda) return res.status(404).json({ erro: "Venda não encontrada." });
    if (venda.excluida) return res.status(400).json({ erro: "Venda excluída." });
    if (venda.tipo_pessoa === "juridica")
      return res.status(400).json({ erro: "Esta venda é de empresa; use o fluxo de vidas/colaboradores." });

    const deps = qDeps.all(vendaId);
    const pend = deps.filter((d) => !d.liberado);
    if (!pend.length) return res.status(400).json({ erro: "Nenhum dependente pendente para incluir." });

    const r = await incluirDependentes(venda, deps);
    const okDep = db.prepare("UPDATE dependentes SET liberado=1, protheus_erro=NULL WHERE id=?");
    const errDep = db.prepare("UPDATE dependentes SET protheus_erro=? WHERE id=?");
    let todos = true;
    for (const d of r.dependentes) {
      if (d.ok) okDep.run(d.id);
      else { errDep.run(d.erro, d.id); todos = false; }
    }
    if (r.matric && !venda.protheus_matric)
      db.prepare("UPDATE vendas SET protheus_matric=?, updated_at=datetime('now') WHERE id=?").run(r.matric, vendaId);
    db.prepare("UPDATE vendas SET liberacao_erro=?, updated_at=datetime('now') WHERE id=?")
      .run(todos ? null : "Falha ao incluir um ou mais dependentes.", vendaId);

    logEvento("inclusao_dependentes", vendaId, { por: req.usuario?.nome || null, ...r });
    res.json({ ok: todos, matric: r.matric, dependentes: r.dependentes, dryRun: r.dryRun });
  } catch (e) {
    if (e.titularPendente) return res.status(409).json({ erro: e.message, titularPendente: true });
    res.status(500).json({ erro: e.message });
  }
});

// reenviar manualmente o callback de pagamento ao N8N (ex.: venda que não disparou)
app.post("/api/vendas/:id/reenviar-webhook", async (req, res) => {
  try {
    if (req.usuario?.papel !== "admin")
      return res.status(403).json({ erro: "Apenas administradores podem reenviar o webhook." });
    const vendaId = Number(req.params.id);
    const venda = qVenda.get(vendaId);
    if (!venda) return res.status(404).json({ erro: "Venda não encontrada." });
    if (!["confirmado", "recebido"].includes(venda.status_pagamento))
      return res.status(400).json({ erro: "A venda ainda não está paga — nada a reenviar." });
    const ok = await notificarN8N(venda, "pagamento_confirmado", { origem: "reenvio_manual" });
    if (ok) db.prepare("UPDATE vendas SET n8n_notificado_pago=1 WHERE id=?").run(vendaId);
    logEvento("n8n_reenvio_manual", vendaId, { por: req.usuario?.nome || req.usuario?.login || null, ok });
    res.json({ ok, entregue: ok });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// =====================================================================
//  Processamento de pagamento (compartilhado por webhook e sincronização)
// =====================================================================
function resolverVendaId(payment) {
  let vendaId = null;
  if (payment.subscription) {
    vendaId = db.prepare("SELECT id FROM vendas WHERE asaas_subscription_id=?").get(payment.subscription)?.id ?? null;
  }
  if (!vendaId && payment.externalReference?.startsWith("venda:")) {
    vendaId = Number(payment.externalReference.split(":")[1]) || null;
  }
  return vendaId;
}

async function processarPagamento(payment, origem) {
  const vendaId = resolverVendaId(payment);
  upsertCobranca(payment, vendaId);
  if (!vendaId) return { vendaId: null, acao: null };

  db.prepare("UPDATE vendas SET status_pagamento=?, updated_at=datetime('now') WHERE id=?")
    .run(mapPagamento(payment.status), vendaId);

  let acao = null;
  if (PAGO.has(payment.status)) {
    const venda = qVenda.get(vendaId);
    // avisa o N8N do pagamento confirmado — entrega garantida: só marca como notificado
    // quando o POST volta OK; enquanto não, o polling reenvia (cobre N8N fora do ar / env
    // ainda não configurada). O N8N deduplica pelo venda_id, então reenvio é seguro.
    if (venda && !venda.n8n_notificado_pago) {
      const ok = await notificarN8N(venda, "pagamento_confirmado", { origem });
      if (ok) db.prepare("UPDATE vendas SET n8n_notificado_pago=1 WHERE id=?").run(vendaId);
    }
    if (venda && venda.bloqueado) {
      // estava bloqueado por inadimplência e regularizou -> desbloqueia
      try { await executarDesbloqueio(vendaId, origem); acao = "desbloqueado"; }
      catch (e) { console.error(`Desbloqueio (${origem}) venda ${vendaId}:`, e.message); }
    } else if (venda && venda.status_liberacao !== "liberado") {
      // primeira confirmação -> libera no portal (idempotente)
      try { await executarLiberacao(vendaId, origem); acao = "liberado"; }
      catch (e) { console.error(`Liberação (${origem}) venda ${vendaId}:`, e.message); }
    }
  } else if (payment.status === "OVERDUE" && AUTO_BLOQUEAR_VENCIDO) {
    // inadimplência -> bloqueia no portal (a matrícula é resolvida dentro de executarBloqueio)
    const venda = qVenda.get(vendaId);
    if (venda && !venda.bloqueado) {
      try { await executarBloqueio(vendaId, { motivo: "000002", origem }); acao = "bloqueado"; }
      catch (e) { console.error(`Bloqueio (${origem}) venda ${vendaId}:`, e.message); }
    }
  }
  return { vendaId, acao };
}

// =====================================================================
//  Webhook Asaas (tempo real — usado quando há URL pública)
// =====================================================================
app.post("/webhooks/asaas", async (req, res) => {
  const expected = process.env.ASAAS_WEBHOOK_TOKEN;
  if (expected && req.get("asaas-access-token") !== expected) {
    return res.status(401).json({ erro: "token inválido" });
  }
  const evt = req.body || {};
  const payment = evt.payment;
  logEvento("webhook", evt.event, { id: evt.id, paymentId: payment?.id, status: payment?.status });
  res.json({ received: true }); // responde rápido para o Asaas não reenfileirar
  if (!payment) return;
  try { await processarPagamento(payment, `webhook:${evt.event}`); }
  catch (e) { console.error("Erro processando webhook:", e.message); logEvento("webhook_erro", evt?.event, { erro: e.message }); }
});

// =====================================================================
//  Sincronização com o Asaas (polling — funciona sem URL pública)
// =====================================================================
async function sincronizarAsaas(origem = "auto") {
  if (!asaas.configured) throw new Error("Asaas não configurado (defina ASAAS_API_KEY).");
  const vendas = db.prepare(
    "SELECT id, asaas_subscription_id FROM vendas WHERE excluida=0 AND asaas_subscription_id IS NOT NULL AND assinatura_status='ativa'"
  ).all();

  let cobrancasVistas = 0;
  const acoes = [];
  for (const v of vendas) {
    try {
      const pays = await asaas.getSubscriptionPayments(v.asaas_subscription_id);
      for (const p of pays?.data || []) {
        cobrancasVistas++;
        const r = await processarPagamento(p, `sync:${origem}`);
        if (r.acao) acoes.push({ venda: v.id, acao: r.acao });
      }
    } catch (e) {
      logEvento("sync_erro", v.id, { erro: e.message });
    }
  }
  ultimaSync = new Date().toISOString();
  logEvento("sync", null, { origem, assinaturas: vendas.length, cobrancasVistas, acoes });
  return { assinaturas: vendas.length, cobrancasVistas, acoes, ultimaSync };
}

// sincronização manual (botão "Sincronizar com o Asaas")
app.post("/api/asaas/sincronizar", async (req, res) => {
  try { const r = await sincronizarAsaas("manual"); res.json({ ok: true, ...r }); }
  catch (e) { res.status(500).json({ erro: e.message }); }
});

app.get("/api/asaas/status", (req, res) => {
  const k = process.env.ASAAS_API_KEY || "";
  res.json({
    configurado: asaas.configured, baseUrl: asaas.baseUrl, ultimaSync, intervaloMin: SYNC_MIN,
    // diagnóstico (não expõe o segredo): confirma se a chave chegou íntegra
    keyPrefix: k.slice(0, 11), keyLen: k.length, keyOk: k.startsWith("$aact_") && k.includes("::$aach_"),
  });
});

// =====================================================================
//  Relatórios e exportação
// =====================================================================

// Evolução da carteira: vidas e MRR acumulados por mês
app.get("/api/relatorios/carteira", (req, res) => {
  const rows = db
    .prepare(
      `SELECT substr(created_at,1,7) AS mes,
              COUNT(*) AS vendas,
              SUM(valor) AS receita,
              SUM(1 + (SELECT COUNT(*) FROM dependentes d WHERE d.venda_id=v.id)) AS vidas
       FROM vendas v
       GROUP BY mes ORDER BY mes`
    )
    .all();
  let vidasAcc = 0, mrrAcc = 0;
  const serie = rows.map((r) => {
    vidasAcc += r.vidas;
    mrrAcc += r.receita;
    return { mes: r.mes, vendas: r.vendas, vidas: r.vidas, vidasAcumuladas: vidasAcc, mrr: Number(mrrAcc.toFixed(2)) };
  });
  res.json(serie);
});

// Inadimplência: vendas com cobranças vencidas (valor em risco e dias em atraso)
app.get("/api/relatorios/inadimplencia", (req, res) => {
  const rows = db
    .prepare(
      `SELECT v.id AS venda_id, v.titular_nome, v.titular_cpf, v.tipo_plano, v.bloqueado,
              COUNT(c.id) AS qtd_vencidas,
              COALESCE(SUM(c.value),0) AS valor_em_risco,
              MIN(c.due_date) AS vencimento_mais_antigo
       FROM cobrancas c
       JOIN vendas v ON v.id = c.venda_id
       WHERE c.status = 'OVERDUE'
       GROUP BY v.id
       ORDER BY vencimento_mais_antigo ASC`
    )
    .all();
  const hoje = new Date();
  const lista = rows.map((r) => {
    const dias = r.vencimento_mais_antigo
      ? Math.max(0, Math.floor((hoje - new Date(r.vencimento_mais_antigo)) / 86400000))
      : 0;
    return { ...r, dias_atraso: dias };
  });
  const total = lista.reduce((s, r) => s + r.valor_em_risco, 0);
  res.json({ total_em_risco: Number(total.toFixed(2)), clientes: lista.length, lista });
});

// Churn: cancelamentos no período, taxa e motivos
app.get("/api/relatorios/churn", (req, res) => {
  const hoje = new Date().toISOString().slice(0, 10);
  const de = (req.query.de || `${hoje.slice(0, 7)}-01`).slice(0, 10);
  const ate = (req.query.ate || hoje).slice(0, 10);

  const canceladas = db
    .prepare("SELECT COUNT(*) n FROM vendas WHERE excluida=0 AND assinatura_cancelada_em BETWEEN ? AND ?")
    .get(de, ate).n;
  const ativasNoInicio = db
    .prepare("SELECT COUNT(*) n FROM vendas WHERE excluida=0 AND date(created_at) < ? AND asaas_subscription_id IS NOT NULL")
    .get(de).n;
  const taxa = ativasNoInicio ? Number(((canceladas / ativasNoInicio) * 100).toFixed(1)) : 0;

  const porMotivo = db
    .prepare(
      `SELECT COALESCE(bloqueio_motivo,'—') motivo, COUNT(*) n
       FROM vendas WHERE excluida=0 AND assinatura_cancelada_em BETWEEN ? AND ? GROUP BY motivo ORDER BY n DESC`
    )
    .all(de, ate);
  const lista = db
    .prepare(
      `SELECT id, titular_nome, tipo_plano, valor, assinatura_cancelada_em, bloqueio_motivo
       FROM vendas WHERE excluida=0 AND assinatura_cancelada_em BETWEEN ? AND ? ORDER BY assinatura_cancelada_em DESC`
    )
    .all(de, ate);

  res.json({ periodo: { de, ate }, canceladas, taxaChurn: taxa, porMotivo, lista });
});

// Auditoria: log de eventos do sistema (apenas admin)
app.get("/api/auditoria", (req, res) => {
  if (req.usuario?.papel !== "admin")
    return res.status(403).json({ erro: "Apenas administradores acessam a auditoria." });
  const q = (req.query.q || "").toString().trim();
  const limite = Math.min(Math.max(Number(req.query.limite) || 300, 1), 1000);
  let sql = "SELECT id, tipo, referencia, detalhe, created_at FROM eventos";
  const args = [];
  if (q) {
    sql += " WHERE tipo LIKE ? OR referencia LIKE ? OR detalhe LIKE ?";
    args.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  sql += " ORDER BY id DESC LIMIT ?";
  args.push(limite);
  const rows = db.prepare(sql).all(...args).map((r) => {
    let detalhe = null;
    try { detalhe = r.detalhe ? JSON.parse(r.detalhe) : null; } catch { detalhe = r.detalhe; }
    return { ...r, detalhe };
  });
  res.json(rows);
});

function csvEscape(v) {
  if (v == null) return "";
  const s = String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function sendCsv(res, filename, headers, rows) {
  const linhas = [headers.join(";"), ...rows.map((r) => r.map(csvEscape).join(";"))];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send("﻿" + linhas.join("\r\n")); // BOM p/ Excel abrir acentos
}

app.get("/api/export/vendas.csv", (req, res) => {
  const rows = db.prepare(`SELECT v.*, (SELECT COUNT(*) FROM dependentes d WHERE d.venda_id=v.id) qd FROM vendas v WHERE v.excluida=0 ORDER BY v.id`).all();
  sendCsv(
    res, "vendas.csv",
    ["ID","Titular","CPF","Plano","Valor","Dependentes","Pagamento","Liberacao","Bloqueado","Matricula","Assinatura","Vendedor","Criada em"],
    rows.map((v) => [v.id, v.titular_nome, v.titular_cpf, v.tipo_plano, v.valor, v.qd, v.status_pagamento, v.status_liberacao, v.bloqueado ? "Sim" : "Nao", v.protheus_matric, v.assinatura_status, v.vendedor, v.created_at])
  );
});

app.get("/api/export/cobrancas.csv", (req, res) => {
  const rows = db.prepare(`SELECT c.*, v.titular_nome FROM cobrancas c LEFT JOIN vendas v ON v.id=c.venda_id ORDER BY c.due_date`).all();
  sendCsv(
    res, "cobrancas.csv",
    ["ID Asaas","Titular","Forma","Valor","Status","Vencimento","Pagamento"],
    rows.map((c) => [c.asaas_payment_id, c.titular_nome, c.billing_type, c.value, c.status, c.due_date, c.payment_date])
  );
});

// health
app.get("/api/health", (req, res) => res.json({ ok: true, ts: new Date().toISOString() }));

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => {
  const p = protheusConfig();
  console.log(`\n  Banneg Telemedicina rodando em  http://localhost:${PORT}`);
  console.log(`  Asaas:    ${asaas.configured ? asaas.baseUrl : "⚠  ASAAS_API_KEY não configurada"}`);
  console.log(`  Protheus: ${p.baseUrl || "não configurado"}  ${p.dryRun ? "(MODO SIMULAÇÃO)" : "(LIBERAÇÃO REAL)"}`);
  console.log(`  Webhook:  POST http://localhost:${PORT}/webhooks/asaas`);

  // Sincronização automática com o Asaas (polling)
  if (asaas.configured && SYNC_MIN > 0) {
    console.log(`  Sync:     a cada ${SYNC_MIN} min (polling do Asaas)\n`);
    setTimeout(() => sincronizarAsaas("inicial").catch((e) => console.error("Sync inicial:", e.message)), 8000);
    setInterval(() => sincronizarAsaas("auto").catch((e) => console.error("Sync:", e.message)), SYNC_MIN * 60_000);
  } else {
    console.log("");
  }
});
