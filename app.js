const PRECO_COMPRA = 500;
const PRECO_VENDA = 900;
const DB_NAME = "meu-pastel-dados";
const DB_VERSION = 1;
const MOVEMENT_NAMES = {
  sale: "Venda",
  purchase: "Retirada da padaria",
  client_payment: "Pagamento de cliente",
  bakery_payment: "Pagamento à padaria",
  consumption: "Pastel consumido",
  expense: "Outra despesa",
  wallet_adjustment: "Ajuste da carteira",
};

let db;
let toastTimer;
let editingId = null;
let editingMovement = null;
let installPrompt = null;

const $ = (id) => document.getElementById(id);
const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const money = (cents) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format((cents || 0) / 100);
const dateBR = (iso) => {
  if (!iso) return "";
  const [year, month, day] = iso.split("-");
  return `${day}/${month}/${year}`;
};
const escapeHTML = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function parseMoney(text, allowZero = false) {
  let value = String(text || "").trim().replace(/R\$/gi, "").replace(/\s/g, "");
  if (value.includes(",")) value = value.replace(/\./g, "").replace(",", ".");
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || (!allowZero && number === 0)) throw new Error("Digite um valor válido, como 25,00.");
  return Math.round(number * 100);
}
function parseQty(value) {
  const qty = Number.parseInt(String(value), 10);
  if (!Number.isInteger(qty) || qty <= 0) throw new Error("A quantidade precisa ser um número maior que zero.");
  return qty;
}
function parseDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) throw new Error("Escolha uma data válida.");
  const check = new Date(`${value}T12:00:00`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== value) throw new Error("Escolha uma data válida.");
  return value;
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore("movements", { keyPath: "id", autoIncrement: true });
      database.createObjectStore("customers", { keyPath: "id", autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Não consegui abrir os dados deste aparelho."));
  });
}
function storeRequest(storeName, mode, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let request;
    try { request = action(store); } catch (error) { reject(error); return; }
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error || request?.error || new Error("Erro ao salvar os dados."));
    tx.onabort = () => reject(tx.error || new Error("A operação foi cancelada."));
  });
}
const getAll = (storeName) => storeRequest(storeName, "readonly", (s) => s.getAll());
const addRecord = (storeName, item) => storeRequest(storeName, "readwrite", (s) => s.add(item));
const putRecord = (storeName, item) => storeRequest(storeName, "readwrite", (s) => s.put(item));
const deleteRecord = (storeName, id) => storeRequest(storeName, "readwrite", (s) => s.delete(id));

function normalizeName(value) {
  return String(value || "").trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}
function similarity(a, b) {
  if (!a || !b) return 0;
  const rows = Array.from({ length: a.length + 1 }, (_, i) => i);
  let prev = rows;
  for (let j = 1; j <= b.length; j++) {
    const cur = [j];
    for (let i = 1; i <= a.length; i++) {
      cur[i] = Math.min(cur[i - 1] + 1, prev[i] + 1, prev[i - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[a.length] / Math.max(a.length, b.length);
}
async function resolveCustomer(rawName) {
  const name = String(rawName || "").trim().replace(/\s+/g, " ");
  if (name.length < 2) throw new Error("Digite o nome da pessoa.");
  const customers = await getAll("customers");
  const normalized = normalizeName(name);
  const exact = customers.filter((c) => normalizeName(c.name) === normalized);
  for (const candidate of exact) {
    if (candidate.name === name) return candidate;
    if (window.confirm(`Já existe “${candidate.name}”. “${name}” é a mesma pessoa?\n\nOK: usar o cadastro existente\nCancelar: cadastrar como outra pessoa`)) return candidate;
  }
  const suggestions = customers.map((c) => ({ customer: c, score: similarity(normalized, normalizeName(c.name)) }))
    .filter((item) => item.score >= 0.72).sort((a, b) => b.score - a.score).slice(0, 3);
  for (const { customer } of suggestions) {
    if (window.confirm(`Encontrei “${customer.name}”, que parece com “${name}”.\n\nÉ a mesma pessoa?`)) return customer;
  }
  const id = await addRecord("customers", { name });
  return { id, name };
}

async function allMovements() { return (await getAll("movements")).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id); }
function receivableFor(customerId, movements) {
  return movements.filter((m) => m.type === "sale" && m.customerId === customerId)
    .reduce((sum, m) => sum + m.amount - m.paidAtSale, 0) -
    movements.filter((m) => m.type === "client_payment" && m.customerId === customerId).reduce((sum, m) => sum + m.amount, 0);
}
function totals(movements) {
  const purchases = movements.filter((m) => m.type === "purchase").reduce((s, m) => s + m.quantity * m.unitCost, 0);
  const bakeryPayments = movements.filter((m) => m.type === "bakery_payment").reduce((s, m) => s + m.amount, 0);
  const sales = movements.filter((m) => m.type === "sale");
  const paidSales = sales.reduce((s, m) => s + m.paidAtSale, 0);
  const clientPayments = movements.filter((m) => m.type === "client_payment").reduce((s, m) => s + m.amount, 0);
  const walletAdjustments = movements.filter((m) => m.type === "wallet_adjustment").reduce((s, m) => s + m.amount, 0);
  const stock = movements.filter((m) => m.type === "purchase").reduce((s, m) => s + m.quantity, 0) -
    movements.filter((m) => m.type === "sale" || m.type === "consumption").reduce((s, m) => s + m.quantity, 0);
  const receivable = sales.reduce((s, m) => s + m.amount - m.paidAtSale, 0) - clientPayments;
  const expenses = movements.filter((m) => m.type === "expense").reduce((s, m) => s + m.amount, 0);
  const wallet = paidSales + clientPayments - bakeryPayments - expenses + walletAdjustments;
  return { purchases, bakeryPayments, sales, paidSales, clientPayments, walletAdjustments, stock,
    receivable: Math.max(0, receivable), bakeryDebt: Math.max(0, purchases - bakeryPayments),
    wallet, cashIn: paidSales + clientPayments, expenses };
}
function showToast(message, error = false) {
  const toast = $("toast");
  toast.textContent = message;
  toast.style.background = error ? "#9b3833" : "#183c2d";
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2600);
}
function showError(error) { showToast(error?.message || String(error), true); }
function addMovement(item) { return addRecord("movements", { createdAt: new Date().toISOString(), ...item }); }

async function registerQuickSale() {
  try {
    const text = $("quick-sale").value.trim();
    const parts = text.split(/\s+/).filter(Boolean);
    const quantityParts = parts.filter((part) => /^\d+$/.test(part));
    const statusWords = new Set(["anotado", "anotada", "fiado", "fiada", "pago", "paga"]);
    const statusParts = parts.filter((part) => statusWords.has(normalizeName(part)));
    if (quantityParts.length !== 1) throw new Error("Digite um nome e uma quantidade, por exemplo: Oliveira 3 ou 3 Oliveira.");
    const quantity = parseQty(quantityParts[0]);
    const statuses = new Set(statusParts.map((part) => ["pago", "paga"].includes(normalizeName(part)) ? "pago" : "anotado"));
    if (statuses.size > 1) throw new Error("Use apenas um tipo de venda: pago ou anotado.");
    const rawName = parts.filter((part) => !/^\d+$/.test(part) && !statusWords.has(normalizeName(part))).join(" ");
    if (!rawName) throw new Error("Digite o nome da pessoa junto com a quantidade.");
    const date = parseDate($("sale-date").value || localDate());
    const customer = await resolveCustomer(rawName);
    const amount = quantity * PRECO_VENDA;
    const paidAtSale = statuses.has("pago") ? amount : 0;
    const current = totals(await allMovements());
    if (quantity > current.stock) throw new Error(`Seu estoque atual é de ${current.stock} pastéis. Registre uma retirada antes dessa venda.`);
    await addMovement({ type: "sale", date, customerId: customer.id, customerName: customer.name,
      quantity, amount, paidAtSale });
    $("quick-sale").value = "";
    $("quick-sale").focus();
    showToast(`${quantity} pastel(is) de ${customer.name}: ${paidAtSale ? "pago" : "anotado"}.`);
    await refreshAll();
  } catch (error) { showError(error); }
}

async function registerPurchase(event) {
  event.preventDefault();
  try {
    const quantity = parseQty($("purchase-quantity").value);
    const date = parseDate($("purchase-date").value);
    await addMovement({ type: "purchase", date, quantity, unitCost: PRECO_COMPRA, amount: quantity * PRECO_COMPRA });
    event.target.reset(); $("purchase-date").value = localDate();
    showToast(`Retirada salva: ${quantity} pastéis. Dívida +${money(quantity * PRECO_COMPRA)}.`);
    await refreshAll();
  } catch (error) { showError(error); }
}
async function registerBakeryPayment(event) {
  event.preventDefault();
  try {
    const amount = parseMoney($("bakery-payment-amount").value);
    const date = parseDate($("bakery-payment-date").value);
    const current = totals(await allMovements());
    if (amount > current.bakeryDebt) throw new Error(`A dívida atual é ${money(current.bakeryDebt)}.`);
    await addMovement({ type: "bakery_payment", date, amount });
    event.target.reset(); $("bakery-payment-date").value = localDate();
    showToast(`Pagamento de ${money(amount)} registrado.`); await refreshAll();
  } catch (error) { showError(error); }
}
async function registerConsumption(event) {
  event.preventDefault();
  try {
    const quantity = parseQty($("consumption-quantity").value);
    const date = parseDate($("consumption-date").value);
    const current = totals(await allMovements());
    if (quantity > current.stock) throw new Error(`Seu estoque atual é de ${current.stock} pastéis.`);
    await addMovement({ type: "consumption", date, quantity, amount: quantity * PRECO_COMPRA });
    event.target.reset(); $("consumption-date").value = localDate();
    showToast(`Consumo de ${quantity} pastel(is) registrado.`); await refreshAll();
  } catch (error) { showError(error); }
}
async function registerExpense(event) {
  event.preventDefault();
  try {
    const amount = parseMoney($("expense-amount").value);
    const date = parseDate($("expense-date").value);
    const note = $("expense-note").value.trim();
    if (!note) throw new Error("Digite o motivo da despesa.");
    await addMovement({ type: "expense", date, amount, note });
    event.target.reset(); $("expense-date").value = localDate();
    showToast(`Despesa de ${money(amount)} registrada.`); await refreshAll();
  } catch (error) { showError(error); }
}
async function registerClientPayment(event) {
  event.preventDefault();
  try {
    const rawName = $("payment-client").value.trim();
    const amount = parseMoney($("payment-amount").value);
    const date = parseDate($("payment-date").value);
    const customer = await resolveCustomer(rawName);
    const movements = await allMovements();
    const debt = receivableFor(customer.id, movements);
    if (debt <= 0) throw new Error(`${customer.name} não tem dívida em aberto.`);
    if (amount > debt) throw new Error(`${customer.name} deve ${money(debt)}.`);
    await addMovement({ type: "client_payment", date, customerId: customer.id,
      customerName: customer.name, amount });
    event.target.reset(); $("payment-date").value = localDate();
    showToast(`Recebimento de ${money(amount)} de ${customer.name} salvo.`); await refreshAll();
  } catch (error) { showError(error); }
}
async function setWallet(event) {
  event.preventDefault();
  try {
    const target = parseMoney($("wallet-target").value, true);
    const date = parseDate($("wallet-date").value);
    const note = $("wallet-note").value.trim();
    const current = totals(await allMovements()).wallet;
    const difference = target - current;
    if (!difference) throw new Error("A carteira já está nesse valor.");
    await addMovement({ type: "wallet_adjustment", date, amount: difference, note });
    event.target.reset(); $("wallet-date").value = localDate();
    showToast(`Carteira ajustada para ${money(target)}.`); await refreshAll();
  } catch (error) { showError(error); }
}

function metricCard(label, value, warn = false) {
  return `<article class="metric-card${warn ? " warn" : ""}"><div class="metric-label">${escapeHTML(label)}</div><div class="metric-value">${escapeHTML(value)}</div></article>`;
}
async function renderMetrics(movements) {
  const t = totals(movements);
  const people = await getAll("customers");
  const due = people.map((p) => ({ ...p, debt: receivableFor(p.id, movements) })).filter((p) => p.debt > 0);
  $("metrics-grid").innerHTML = [
    metricCard("No estoque", `${t.stock} un.`, t.stock < 5),
    metricCard("Entrou", money(t.cashIn)),
    metricCard("Na carteira", money(t.wallet)),
    metricCard("Clientes devem", money(t.receivable), t.receivable > 0),
    metricCard("Deve à padaria", money(t.bakeryDebt), t.bakeryDebt > 0),
  ].join("");
  const debtList = $("debtors-list");
  $("debtor-count").textContent = String(due.length);
  if (!due.length) {
    debtList.className = "list-stack empty-state";
    debtList.textContent = "Ninguém está devendo.";
  } else {
    debtList.className = "list-stack";
    debtList.innerHTML = due.sort((a, b) => b.debt - a.debt).map((p) => `
      <div class="debt-row"><div class="debt-main"><div class="debt-name">${escapeHTML(p.name)}</div><div class="debt-meta">Saldo em aberto</div></div>
      <div class="debt-actions"><div class="debt-value">${money(p.debt)}</div><button class="small-button" data-receive="${p.id}" data-name="${escapeHTML(p.name)}" data-debt="${p.debt}">Receber</button></div></div>`).join("");
    debtList.querySelectorAll("[data-receive]").forEach((button) => button.addEventListener("click", () => {
      $("payment-client").value = button.dataset.name;
      $("payment-amount").value = (Number(button.dataset.debt) / 100).toFixed(2).replace(".", ",");
      document.querySelector('[data-screen="clientes"]').click(); $("payment-amount").focus();
    }));
  }
  renderToday(movements);
  renderMonthly(movements);
}
function renderToday(movements) {
  const today = localDate();
  const daily = movements.filter((m) => m.type === "sale" && m.date === today).sort((a, b) => b.id - a.id);
  const paidQty = daily.filter((m) => m.paidAtSale === m.amount).reduce((s, m) => s + m.quantity, 0);
  const creditQty = daily.filter((m) => m.paidAtSale < m.amount).reduce((s, m) => s + m.quantity, 0);
  const dayMovements = movements.filter((m) => m.date === today);
  const dayIn = dayMovements.filter((m) => m.type === "sale").reduce((s, m) => s + m.paidAtSale, 0) + dayMovements.filter((m) => m.type === "client_payment").reduce((s, m) => s + m.amount, 0);
  const dayOut = dayMovements.filter((m) => ["bakery_payment", "expense"].includes(m.type)).reduce((s, m) => s + m.amount, 0);
  const stockNow = totals(movements).stock;
  $("daily-close").innerHTML = [["Dinheiro recebido", money(dayIn)], ["Saídas do caixa", money(dayOut)], ["Saldo líquido do dia", money(dayIn - dayOut)], ["Estoque restante", `${stockNow} un.`]].map(([label, value]) => `<div class="report-line"><span>${label}</span><strong>${value}</strong></div>`).join("");
  $("today-label").textContent = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short" }).format(new Date(`${today}T12:00:00`));
  $("sale-count").textContent = String(daily.length);
  const list = $("daily-sales");
  if (!daily.length) {
    list.className = "list-stack empty-state"; list.textContent = "Nenhuma venda anotada hoje.";
  } else {
    list.className = "list-stack";
    list.innerHTML = `<div class="report-line"><span>Pagos</span><strong>${paidQty} pastéis · ${money(paidQty * PRECO_VENDA)}</strong></div>
      <div class="report-line"><span>Anotados</span><strong>${creditQty} pastéis · ${money(creditQty * PRECO_VENDA)}</strong></div>` +
      daily.map((m) => `<div class="sale-row"><div class="sale-main"><div class="sale-name">${escapeHTML(m.customerName)} · ${m.quantity} pastel(is)</div><div class="sale-meta"><span class="status-tag ${m.paidAtSale ? "status-paid" : "status-credit"}">${m.paidAtSale ? "Pago" : "Anotado"}</span></div></div><div class="sale-value">${money(m.amount)}</div></div>`).join("");
  }
}
function renderMonthly(movements) {
  const month = $("report-month").value || localDate().slice(0, 7);
  const list = movements.filter((m) => m.date.startsWith(month));
  const sales = list.filter((m) => m.type === "sale");
  const paid = sales.reduce((s, m) => s + m.paidAtSale, 0);
  const credit = sales.reduce((s, m) => s + (m.amount - m.paidAtSale), 0);
  const receivedLater = list.filter((m) => m.type === "client_payment").reduce((s, m) => s + m.amount, 0);
  const purchaseQty = list.filter((m) => m.type === "purchase").reduce((s, m) => s + m.quantity, 0);
  const purchaseCost = list.filter((m) => m.type === "purchase").reduce((s, m) => s + m.quantity * m.unitCost, 0);
  const bakeryPaid = list.filter((m) => m.type === "bakery_payment").reduce((s, m) => s + m.amount, 0);
  const consumed = list.filter((m) => m.type === "consumption").reduce((s, m) => s + m.quantity, 0);
  const expenses = list.filter((m) => m.type === "expense").reduce((s, m) => s + m.amount, 0);
  const profitEstimate = sales.reduce((s, m) => s + m.quantity * (PRECO_VENDA - PRECO_COMPRA), 0) - consumed * PRECO_COMPRA - expenses;
  const customerIds = [...new Set(movements.filter((m) => m.type === "sale").map((m) => m.customerId))];
  const debtByCustomer = customerIds.map((id) => {
    const customerMovements = movements.filter((m) => m.customerId === id);
    const name = customerMovements.find((m) => m.customerName)?.customerName || "Cliente";
    return { name, debt: receivableFor(id, movements) };
  }).filter((item) => item.debt > 0).sort((a, b) => b.debt - a.debt);
  const report = $("monthly-report");
  report.innerHTML = [
    ["Pastéis vendidos", `${sales.reduce((s, m) => s + m.quantity, 0)} un.`],
    ["Vendas pagas no ato", money(paid)], ["Vendas anotadas", money(credit)],
    ["Recebido depois dos clientes", money(receivedLater)], ["Total que entrou no mês", money(paid + receivedLater)],
    ["Retirado da padaria", `${purchaseQty} un. · ${money(purchaseCost)}`],
    ["Pagamentos à padaria", money(bakeryPaid)], ["Pastéis consumidos", `${consumed} un.`],
    ["Outras despesas", money(expenses)],
    ["Resultado estimado", money(profitEstimate)],
  ].map(([a, b]) => `<div class="report-line"><span>${escapeHTML(a)}</span><strong>${escapeHTML(b)}</strong></div>`).join("") +
    `<p class="helper">Resultado estimado: margem de R$ 4 por pastel vendido menos o custo dos consumos e outras despesas.</p>` +
    `<h4 class="report-subheading">Saldo atual de cada cliente</h4>` +
    (debtByCustomer.length ? debtByCustomer.map((item) => `<div class="report-line"><span>${escapeHTML(item.name)}</span><strong>${money(item.debt)}</strong></div>`).join("") : `<p class="helper">Nenhum cliente com dívida em aberto.</p>`);
}
function movementDetails(m) {
  switch (m.type) {
    case "sale": return `${m.customerName} · ${m.quantity} un. · ${m.paidAtSale ? "pago" : "anotado"} · ${money(m.amount)}`;
    case "purchase": return `${m.quantity} pastéis · custo ${money(m.quantity * m.unitCost)}`;
    case "client_payment": return `${m.customerName} pagou ${money(m.amount)}`;
    case "bakery_payment": return `Pagamento de ${money(m.amount)}`;
    case "consumption": return `${m.quantity} pastel(is) consumido(s)`;
    case "expense": return `${m.note || "Despesa"} · ${money(m.amount)}`;
    case "wallet_adjustment": return `${m.note || "Ajuste manual"} · ${m.amount >= 0 ? "+" : "−"}${money(Math.abs(m.amount))}`;
    default: return "Lançamento";
  }
}
async function renderHistory(movements) {
  const month = $("history-month").value;
  const list = movements.filter((m) => !month || m.date.startsWith(month)).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  const target = $("history-list");
  if (!list.length) {
    target.className = "list-stack empty-state"; target.textContent = "Não há lançamentos nesse período."; return;
  }
  target.className = "list-stack";
  target.innerHTML = list.slice(0, 100).map((m) => `<div class="history-row">
    <div class="history-main"><div class="history-title">${escapeHTML(MOVEMENT_NAMES[m.type])} · ${escapeHTML(movementDetails(m))}</div><div class="history-meta">${dateBR(m.date)}</div></div>
    <div class="history-actions"><button class="small-button" data-edit="${m.id}">Editar</button><button class="small-button delete" data-delete="${m.id}">Apagar</button></div></div>`).join("");
  target.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => openEdit(Number(b.dataset.edit), movements)));
  target.querySelectorAll("[data-delete]").forEach((b) => b.addEventListener("click", () => removeMovement(Number(b.dataset.delete), movements)));
}
async function refreshAll() {
  const movements = await allMovements();
  await renderMetrics(movements);
  await renderHistory(movements);
}

function openEdit(id, movements) {
  editingId = id;
  editingMovement = movements.find((m) => m.id === id);
  if (!editingMovement) return;
  const m = editingMovement;
  $("edit-title").textContent = MOVEMENT_NAMES[m.type];
  const fields = $("edit-fields");
  fields.innerHTML = `<label class="field">Data<input name="date" type="date" value="${escapeHTML(m.date)}" required></label>`;
  if (["sale", "client_payment"].includes(m.type)) fields.insertAdjacentHTML("beforeend", `<label class="field full">Nome<input name="customerName" value="${escapeHTML(m.customerName)}" required></label>`);
  if (["sale", "purchase", "consumption"].includes(m.type)) fields.insertAdjacentHTML("beforeend", `<label class="field">Quantidade<input name="quantity" type="number" min="1" step="1" value="${m.quantity}" required></label>`);
  if (m.type === "sale") fields.insertAdjacentHTML("beforeend", `<label class="field">Situação<select name="status"><option value="paid" ${m.paidAtSale === m.amount ? "selected" : ""}>Pago</option><option value="credit" ${m.paidAtSale < m.amount ? "selected" : ""}>Anotado</option></select></label>`);
  if (m.type === "purchase") fields.insertAdjacentHTML("beforeend", `<label class="field">Custo por unidade<input name="unitCost" inputmode="decimal" value="${(m.unitCost / 100).toFixed(2).replace(".", ",")}" required></label>`);
  if (["client_payment", "bakery_payment", "wallet_adjustment", "expense"].includes(m.type)) fields.insertAdjacentHTML("beforeend", `<label class="field full">Valor ${m.type === "wallet_adjustment" ? "(pode ser negativo)" : ""}<input name="amount" inputmode="decimal" value="${(m.amount / 100).toFixed(2).replace(".", ",")}" required></label>`);
  if (["wallet_adjustment", "expense"].includes(m.type)) fields.insertAdjacentHTML("beforeend", `<label class="field full">${m.type === "expense" ? "Motivo" : "Motivo (opcional)"}<input name="note" value="${escapeHTML(m.note || "")}" ${m.type === "expense" ? "required" : ""}></label>`);
  $("edit-dialog").showModal();
}
async function saveEdit(event) {
  event.preventDefault();
  if (!editingMovement || editingId == null) return;
  try {
    const form = new FormData(event.target);
    const m = { ...editingMovement, date: parseDate(form.get("date")) };
    if (["sale", "client_payment"].includes(m.type)) {
      const customer = await resolveCustomer(form.get("customerName"));
      m.customerId = customer.id; m.customerName = customer.name;
    }
    if (["sale", "purchase", "consumption"].includes(m.type)) m.quantity = parseQty(form.get("quantity"));
    if (m.type === "sale") {
      m.amount = m.quantity * PRECO_VENDA;
      m.paidAtSale = form.get("status") === "paid" ? m.amount : 0;
    }
    if (m.type === "purchase") {
      m.unitCost = parseMoney(form.get("unitCost"));
      m.amount = m.quantity * m.unitCost;
    }
    if (["client_payment", "bakery_payment", "expense"].includes(m.type)) m.amount = parseMoney(form.get("amount"));
    if (m.type === "expense") m.note = String(form.get("note") || "").trim();
    if (m.type === "wallet_adjustment") {
      const raw = String(form.get("amount")).trim();
      const negative = raw.startsWith("-");
      m.amount = parseMoney(negative ? raw.slice(1) : raw, true) * (negative ? -1 : 1);
      m.note = String(form.get("note") || "").trim();
    }
    await putRecord("movements", m);
    $("edit-dialog").close(); editingId = null; editingMovement = null;
    showToast("Lançamento atualizado."); await refreshAll();
  } catch (error) { showError(error); }
}
async function removeMovement(id, movements) {
  const movement = movements.find((m) => m.id === id);
  if (!movement || !window.confirm(`Apagar “${MOVEMENT_NAMES[movement.type]} — ${movementDetails(movement)}”?\n\nEssa alteração não pode ser desfeita.`)) return;
  await deleteRecord("movements", id);
  showToast("Lançamento apagado."); await refreshAll();
}
async function undoLastMovement() {
  const movements = await allMovements();
  const last = movements.slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || b.id - a.id)[0];
  if (!last) { showToast("Ainda não há lançamentos para desfazer.", true); return; }
  if (!window.confirm(`Desfazer o último lançamento?\n\n${MOVEMENT_NAMES[last.type]} — ${movementDetails(last)}\n${dateBR(last.date)}`)) return;
  await deleteRecord("movements", last.id);
  showToast("Último lançamento desfeito."); await refreshAll();
}
async function resetAll() {
  if (!window.confirm("Apagar todas as vendas, dívidas, pagamentos, consumos e ajustes deste aparelho? Essa ação não pode ser desfeita.")) return;
  if (!window.confirm("Confirma mesmo apagar todos os dados? Se precisar deles, primeiro baixe um backup.")) return;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(["movements", "customers"], "readwrite");
    tx.objectStore("movements").clear(); tx.objectStore("customers").clear();
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
  showToast("Os dados deste aparelho foram apagados."); await refreshAll();
}
async function exportBackup() {
  const data = { app: "meu-pastel", version: 1, exportedAt: new Date().toISOString(),
    customers: await getAll("customers"), movements: await getAll("movements") };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = `backup-meu-pastel-${localDate()}.json`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("Backup baixado.");
}
async function importBackup(event) {
  const file = event.target.files?.[0]; if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== "meu-pastel" || !Array.isArray(data.customers) || !Array.isArray(data.movements)) throw new Error("Esse arquivo não é um backup Meu Pastel válido.");
    if (!window.confirm(`Restaurar ${data.movements.length} lançamentos? Isso substituirá os dados atuais deste aparelho.`)) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["movements", "customers"], "readwrite");
      const movements = tx.objectStore("movements"); const customers = tx.objectStore("customers");
      movements.clear(); customers.clear();
      data.customers.forEach((item) => customers.put(item)); data.movements.forEach((item) => movements.put(item));
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
    showToast("Backup restaurado."); await refreshAll();
  } catch (error) { showError(error); }
  finally { event.target.value = ""; }
}

function setDefaultDates() {
  ["sale-date", "payment-date", "purchase-date", "bakery-payment-date", "consumption-date", "wallet-date", "expense-date"].forEach((id) => $(id).value = localDate());
  $("report-month").value = localDate().slice(0, 7);
  $("history-month").value = localDate().slice(0, 7);
}
function connectUI() {
  $("save-sale").addEventListener("click", registerQuickSale);
  $("quick-sale").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); registerQuickSale(); } });
  $("purchase-form").addEventListener("submit", registerPurchase);
  $("bakery-payment-form").addEventListener("submit", registerBakeryPayment);
  $("consumption-form").addEventListener("submit", registerConsumption);
  $("expense-form").addEventListener("submit", registerExpense);
  $("client-payment-form").addEventListener("submit", registerClientPayment);
  $("wallet-form").addEventListener("submit", setWallet);
  $("report-month").addEventListener("change", async () => renderMonthly(await allMovements()));
  $("history-month").addEventListener("change", async () => renderHistory(await allMovements()));
  $("edit-form").addEventListener("submit", saveEdit);
  $("reset-data").addEventListener("click", resetAll);
  $("undo-last").addEventListener("click", undoLastMovement);
  $("export-data").addEventListener("click", exportBackup);
  $("import-data").addEventListener("change", importBackup);
  document.querySelectorAll(".tab").forEach((button) => button.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === button));
    document.querySelectorAll(".screen").forEach((screen) => screen.classList.toggle("active", screen.id === `screen-${button.dataset.screen}`));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }));
  $("open-install-help").addEventListener("click", () => $("install-dialog").showModal());
  $("close-install-help").addEventListener("click", () => $("install-dialog").close());
  $("install-button").addEventListener("click", async () => {
    if (!installPrompt) return;
    installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; $("install-button").hidden = true;
  });
}
async function init() {
  try {
    db = await openDatabase();
    setDefaultDates(); connectUI(); await refreshAll();
    if ("serviceWorker" in navigator && location.protocol.startsWith("http")) navigator.serviceWorker.register("./sw.js").catch(() => {});
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const installed = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone;
    if (isIOS && !installed) $("open-install-help").hidden = false;
    window.addEventListener("beforeinstallprompt", (event) => { event.preventDefault(); installPrompt = event; $("install-button").hidden = false; });
  } catch (error) {
    document.body.innerHTML = `<main style="max-width:520px;margin:40px auto;padding:20px;font-family:system-ui"><h1>Não consegui abrir o app</h1><p>${escapeHTML(error.message)}</p><p>Abra o link no Safari ou Chrome e tente novamente.</p></main>`;
  }
}
document.addEventListener("DOMContentLoaded", init);

