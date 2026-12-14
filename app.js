const PRECO_COMPRA = 500;
const PRECO_VENDA = 900;
const DB_NAME = "meu-pastel-dados";
const DB_VERSION = 2;
const SUPABASE_URL = "https://jgyslzfbxzxoaeavkfyi.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_pTKS9FIz7OJyteOfe3VrZA_9frF6Qvg";
const CLOUD_TABLE = "pastel_data";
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
let cloudClient = null;
let cloudUser = null;
let cloudLoadPromise = null;
let cloudSyncTimer = null;
let cloudPollTimer = null;
let cloudSyncInProgress = false;
let cloudDirtyDuringSync = false;
let cloudSyncPromise = null;
let currentDebtors = [];
let currentMovements = [];

const $ = (id) => document.getElementById(id);
const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
function newSyncId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = crypto.getRandomValues(new Uint8Array(1))[0] & 15;
    return (c === "x" ? r : (r & 3) | 8).toString(16);
  });
}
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
    request.onupgradeneeded = (event) => {
      const database = request.result;
      const tx = request.transaction;
      if (!database.objectStoreNames.contains("movements")) database.createObjectStore("movements", { keyPath: "id", autoIncrement: true });
      if (!database.objectStoreNames.contains("customers")) database.createObjectStore("customers", { keyPath: "id", autoIncrement: true });
      if (event.oldVersion < 2) {
        ["movements", "customers"].forEach((name) => {
          const cursorRequest = tx.objectStore(name).openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const item = cursor.value;
            if (!item.syncId) item.syncId = newSyncId();
            if (!item.updatedAt) item.updatedAt = new Date().toISOString();
            cursor.update(item);
            cursor.continue();
          };
        });
      }
    };
    request.onblocked = () => setCloudStatus("Feche outras abas do Meu Pastel e abra o app novamente para atualizar os dados.", true);
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error || new Error("Não consegui abrir os dados deste aparelho."));
  });
}
function storeRequest(storeName, mode, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let request;
    try { request = action(store); } catch (error) { reject(error); return; }
    tx.oncomplete = () => {
      resolve(request?.result);
      if (mode === "readwrite" && cloudUser) {
        if (cloudSyncInProgress) cloudDirtyDuringSync = true;
        else scheduleCloudSync();
      }
    };
    tx.onerror = () => reject(tx.error || request?.error || new Error("Erro ao salvar os dados."));
    tx.onabort = () => reject(tx.error || new Error("A operação foi cancelada."));
  });
}
function writeSyncedRecord(storeName, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    let request;
    try { request = action(tx.objectStore(storeName)); } catch (error) { reject(error); return; }
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error || request?.error || new Error("Não consegui atualizar os dados sincronizados."));
    tx.onabort = () => reject(tx.error || new Error("A atualização foi cancelada."));
  });
}
const getAllIncludingDeleted = (storeName) => storeRequest(storeName, "readonly", (s) => s.getAll());
const getAll = async (storeName) => (await getAllIncludingDeleted(storeName)).filter((item) => !item.deletedAt);
const addRecord = (storeName, item) => storeRequest(storeName, "readwrite", (s) => s.add({
  syncId: item.syncId || newSyncId(), updatedAt: new Date().toISOString(), ...item,
}));
const putRecord = (storeName, item) => storeRequest(storeName, "readwrite", (s) => s.put({
  ...item, syncId: item.syncId || newSyncId(), updatedAt: new Date().toISOString(),
}));
async function deleteRecord(storeName, id) {
  const item = await storeRequest(storeName, "readonly", (s) => s.get(id));
  if (item) await putRecord(storeName, { ...item, deletedAt: new Date().toISOString() });
}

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
  return (await getAllIncludingDeleted("customers")).find((customer) => customer.id === id);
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

function setCloudStatus(message, error = false) {
  const status = $("cloud-status");
  if (!status) return;
  status.textContent = message;
  status.classList.toggle("error-text", error);
}
function startCloudPolling() {
  if (cloudPollTimer) return;
  cloudPollTimer = window.setInterval(() => { if (cloudUser) syncCloud(false); }, 60000);
}
function renderCloudControls() {
  if (!$("cloud-auth-form")) return;
  $("cloud-auth-form").hidden = !!cloudUser;
  $("cloud-account").hidden = !cloudUser;
  if (cloudUser) $("cloud-user").textContent = cloudUser.email || "Conta conectada";
}
function loadSupabaseLibrary() {
  if (window.supabase?.createClient) return Promise.resolve();
  if (cloudLoadPromise) return cloudLoadPromise;
  cloudLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2";
    script.onload = resolve;
    script.onerror = () => { cloudLoadPromise = null; reject(new Error("Não consegui carregar a sincronização. Confira a internet e tente de novo.")); };
    document.head.appendChild(script);
  });
  return cloudLoadPromise;
}
async function ensureCloudClient() {
  if (cloudClient) return cloudClient;
  await loadSupabaseLibrary();
  if (!window.supabase?.createClient) throw new Error("A biblioteca de sincronização não carregou.");
  cloudClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  const { data, error } = await cloudClient.auth.getSession();
  if (error) throw error;
  cloudUser = data.session?.user || null;
  cloudClient.auth.onAuthStateChange((_event, session) => {
    cloudUser = session?.user || null;
    renderCloudControls();
    if (cloudUser) { startCloudPolling(); setTimeout(() => syncCloud(false), 0); }
    else setCloudStatus("Entre na mesma conta nos seus aparelhos para sincronizar.");
  });
  renderCloudControls();
  return cloudClient;
}
async function initializeCloud() {
  try {
    await ensureCloudClient();
    if (cloudUser) {
      await syncCloud(false);
      startCloudPolling();
    } else setCloudStatus("Entre na mesma conta nos seus aparelhos para sincronizar.");
  } catch (error) {
    setCloudStatus("Modo local. A sincronização fica disponível quando houver internet.", true);
  }
}
async function authenticateCloud(mode) {
  try {
    setCloudStatus("Conectando à conta segura…");
    const client = await ensureCloudClient();
    const email = $("cloud-email").value.trim();
    const password = $("cloud-password").value;
    if (!email || !password) throw new Error("Digite seu e-mail e uma senha.");
    const result = mode === "signup"
      ? await client.auth.signUp({ email, password })
      : await client.auth.signInWithPassword({ email, password });
    if (result.error) throw result.error;
    cloudUser = result.data.session?.user || null;
    renderCloudControls();
    if (result.data.session) await syncCloud(true);
    else setCloudStatus("Confira seu e-mail para confirmar a conta e depois entre no app.");
  } catch (error) {
    setCloudStatus(error.message || "Não consegui entrar na conta.", true);
  }
}
function scheduleCloudSync() {
  clearTimeout(cloudSyncTimer);
  cloudSyncTimer = setTimeout(() => syncCloud(false), 900);
}
function mergeCloudRecords(local, remote) {
  const merged = new Map();
  for (const item of local || []) if (item.syncId) merged.set(item.syncId, item);
  for (const item of remote || []) {
    if (!item.syncId) continue;
    const current = merged.get(item.syncId);
    if (!current || String(item.updatedAt || "") > String(current.updatedAt || "")) merged.set(item.syncId, item);
  }
  return [...merged.values()];
}
async function localCloudRecords() {
    const customers = await getAllIncludingDeleted("customers");
    const idToSync = new Map();
    for (const customer of customers) {
      if (!customer.syncId) customer.syncId = newSyncId();
      if (!customer.updatedAt) customer.updatedAt = new Date().toISOString();
      idToSync.set(customer.id, customer.syncId);
      await writeSyncedRecord("customers", (store) => store.put(customer));
    }
    const movements = await getAllIncludingDeleted("movements");
    for (const movement of movements) {
      if (!movement.syncId) movement.syncId = newSyncId();
      if (!movement.updatedAt) movement.updatedAt = new Date().toISOString();
      if (movement.customerId != null && !movement.customerSyncId) movement.customerSyncId = idToSync.get(movement.customerId);
      await writeSyncedRecord("movements", (store) => store.put(movement));
    }
    return {
      customers: customers.map(({ id, ...item }) => item),
      movements: movements.map(({ id, customerId, ...item }) => item),
    };
}
async function applyCloudRecords(payload) {
    const localCustomers = await getAllIncludingDeleted("customers");
    const localCustomerBySyncId = new Map(localCustomers.filter((x) => x.syncId).map((x) => [x.syncId, x]));
    for (const customer of payload.customers || []) {
      const local = localCustomerBySyncId.get(customer.syncId);
      const item = { ...customer, ...(local ? { id: local.id } : {}) };
      await writeSyncedRecord("customers", (store) => local ? store.put(item) : store.add(item));
    }
    const customers = await getAllIncludingDeleted("customers");
    const customerIdBySyncId = new Map(customers.map((x) => [x.syncId, x.id]));
    const localMovements = await getAllIncludingDeleted("movements");
    const localMovementBySyncId = new Map(localMovements.filter((x) => x.syncId).map((x) => [x.syncId, x]));
    for (const movement of payload.movements || []) {
      const local = localMovementBySyncId.get(movement.syncId);
      const item = { ...movement, ...(local ? { id: local.id } : {}) };
      if (item.customerSyncId && customerIdBySyncId.has(item.customerSyncId)) item.customerId = customerIdBySyncId.get(item.customerSyncId);
      else delete item.customerId;
      await writeSyncedRecord("movements", (store) => local ? store.put(item) : store.add(item));
    }
}
function cloudPayload(local, remote) {
  return {
    customers: mergeCloudRecords(local.customers, remote?.customers),
    movements: mergeCloudRecords(local.movements, remote?.movements),
  };
}
async function syncCloud(manual = false) {
  if (cloudSyncPromise) return cloudSyncPromise;
  if (!cloudUser) {
    if (manual) showToast("Entre na conta para sincronizar.", true);
    return;
  }
  cloudSyncPromise = (async () => {
    const ownerId = cloudUser.id;
    cloudSyncInProgress = true;
    cloudDirtyDuringSync = false;
    setCloudStatus("Sincronizando dados…");
    try {
      const client = await ensureCloudClient();
      for (let attempt = 0; attempt < 5; attempt++) {
        const { data: row, error: readError } = await client.from(CLOUD_TABLE)
          .select("payload,revision").eq("user_id", ownerId).maybeSingle();
        if (readError) throw readError;
        const local = await localCloudRecords();
        const merged = cloudPayload(local, row?.payload);
        await applyCloudRecords(merged);
        const payload = await localCloudRecords();
        let writeResult;
        if (row) {
          writeResult = await client.from(CLOUD_TABLE).update({ payload, revision: row.revision + 1, updated_at: new Date().toISOString() })
            .eq("user_id", ownerId).eq("revision", row.revision).select("revision").maybeSingle();
        } else {
          writeResult = await client.from(CLOUD_TABLE).insert({ user_id: ownerId, payload, revision: 1 }).select("revision").maybeSingle();
        }
        if (writeResult.error) {
          if (!row && writeResult.error.code === "23505") continue;
          throw writeResult.error;
        }
        if (writeResult.data) {
          setCloudStatus(`Sincronizado · ${new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" }).format(new Date())}`);
          if (manual) showToast("Dados sincronizados entre seus aparelhos.");
          await refreshAll();
          return;
        }
      }
      throw new Error("Outro aparelho sincronizou ao mesmo tempo. Toque em sincronizar de novo.");
    } catch (error) {
      setCloudStatus(error.message || "Falha ao sincronizar.", true);
      if (manual) showError(error);
    } finally {
      cloudSyncInProgress = false;
      cloudSyncPromise = null;
      if (cloudDirtyDuringSync) scheduleCloudSync();
    }
  })();
  return cloudSyncPromise;
}
async function signOutCloud() {
  if (!cloudClient) return;
  const { error } = await cloudClient.auth.signOut();
  if (error) { showError(error); return; }
  cloudUser = null; renderCloudControls();
  setCloudStatus("Conta desconectada. Seus dados locais continuam neste aparelho.");
}

async function registerQuickSale() {
  try {
    const text = $("quick-sale").value.trim();
    const parts = text.replace(/[;,]+/g, " ").split(/\s+/).filter(Boolean);
    const statusWords = new Set(["anotado", "anotada", "fiado", "fiada", "pago", "paga"]);
    const statusOf = (word) => ["pago", "paga"].includes(normalizeName(word)) ? "pago" : "anotado";
    const entries = [];
    if (/^\d+$/.test(parts[0] || "")) {
      let current = null;
      for (const part of parts) {
        if (/^\d+$/.test(part)) {
          if (current) entries.push(current);
          current = { quantity: parseQty(part), nameParts: [], status: "anotado" };
        } else if (statusWords.has(normalizeName(part))) {
          if (!current) throw new Error("Coloque o nome e a quantidade antes da situação, por exemplo: 3 Oliveira pago.");
          current.status = statusOf(part);
        } else {
          if (!current) throw new Error("Comece com a quantidade, por exemplo: 3 Oliveira pago.");
          current.nameParts.push(part);
        }
      }
      if (current) entries.push(current);
    } else {
      let nameParts = [];
      let nextStatus = "anotado";
      for (const part of parts) {
        if (/^\d+$/.test(part)) {
          if (!nameParts.length) throw new Error("Faltou o nome antes da quantidade. Exemplo: Oliveira 3.");
          entries.push({ name: nameParts.join(" "), quantity: parseQty(part), status: nextStatus });
          nameParts = []; nextStatus = "anotado";
        } else if (statusWords.has(normalizeName(part))) {
          if (nameParts.length) nextStatus = statusOf(part);
          else if (entries.length) entries[entries.length - 1].status = statusOf(part);
          else nextStatus = statusOf(part);
        } else nameParts.push(part);
      }
      if (nameParts.length) throw new Error(`Faltou a quantidade de ${nameParts.join(" ")}.`);
    }
    if (!entries.length) throw new Error("Digite nome e quantidade, por exemplo: Luã 1 Oliveira 3 Kauan 2.");
    entries.forEach((entry) => {
      if (!entry.name) entry.name = entry.nameParts.join(" ");
      if (!entry.name.trim()) throw new Error("Confira se cada quantidade está acompanhada do nome da pessoa.");
    });
    const totalQuantity = entries.reduce((sum, entry) => sum + entry.quantity, 0);
    const date = parseDate($("sale-date").value || localDate());
    const current = totals(await allMovements());
    if (totalQuantity > current.stock) throw new Error(`Seu estoque atual é de ${current.stock} pastéis. Você digitou ${totalQuantity}. Registre uma retirada antes dessas vendas.`);
    const prepared = [];
    for (const entry of entries) {
      const customer = await resolveCustomer(entry.name.trim());
      const amount = entry.quantity * PRECO_VENDA;
      prepared.push({ type: "sale", date, customerId: customer.id, customerSyncId: customer.syncId, customerName: customer.name,
        quantity: entry.quantity, amount, paidAtSale: entry.status === "pago" ? amount : 0 });
    }
    for (const movement of prepared) await addMovement(movement);
    $("quick-sale").value = "";
    $("quick-sale").focus();
    const paidCount = prepared.filter((item) => item.paidAtSale === item.amount).length;
    showToast(`${prepared.length} venda(s) anotada(s): ${paidCount} paga(s), ${prepared.length - paidCount} fiada(s), ${totalQuantity} pastel(is).`);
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
    await addMovement({ type: "client_payment", date, customerId: customer.id, customerSyncId: customer.syncId,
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
  currentMovements = movements;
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
  currentDebtors = due.sort((a, b) => b.debt - a.debt);
  renderDebtors();
  renderToday(movements);
  renderMonthly(movements);
}
function renderDebtors() {
  const list = $("debtors-list");
  const query = normalizeName($("debtor-search").value);
  const due = currentDebtors.filter((p) => normalizeName(p.name).includes(query));
  $("debtor-count").textContent = query ? `${due.length}/${currentDebtors.length}` : String(currentDebtors.length);
  if (!due.length) {
    list.className = "list-stack empty-state";
    list.textContent = currentDebtors.length ? "Nenhum cliente encontrado." : "Ninguém está devendo.";
    return;
  }
  list.className = "list-stack";
  list.innerHTML = due.map((p) => {
    const sales = currentMovements.filter((m) => m.type === "sale" && m.customerId === p.id)
      .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    const history = sales.length ? sales.map((m) => `<div class="debt-history-row"><span>${dateBR(m.date)} · ${m.quantity} pastel(is)</span><strong>${money(m.amount)} · ${m.paidAtSale === m.amount ? "Pago" : "Anotado"}</strong></div>`).join("") : `<p class="helper">Sem vendas registradas no histórico.</p>`;
    return `<article class="debtor-card"><div class="debt-row"><div class="debt-main"><div class="debt-name">${escapeHTML(p.name)}</div><div class="debt-meta">Saldo em aberto</div></div>
      <div class="debt-actions"><div class="debt-value">${money(p.debt)}</div><button class="small-button" data-receive="${p.id}" data-name="${escapeHTML(p.name)}" data-debt="${p.debt}">Receber</button></div></div>
      <details class="debt-history"><summary>Ver dia e quantidade de cada compra (${sales.length})</summary><div class="debt-history-list">${history}<p class="helper">O saldo atual já considera todos os pagamentos; os valores acima mostram cada venda original.</p></div></details></article>`;
  }).join("");
  list.querySelectorAll("[data-receive]").forEach((button) => button.addEventListener("click", () => {
    $("payment-client").value = button.dataset.name;
    $("payment-amount").value = (Number(button.dataset.debt) / 100).toFixed(2).replace(".", ",");
    document.querySelector('[data-screen="clientes"]').click(); $("payment-amount").focus();
  }));
}
function renderDailyReport(movements = currentMovements) {
  const date = $("daily-report-date").value;
  if (!date) throw new Error("Escolha a data do relatório primeiro.");
  const sales = movements.filter((m) => m.type === "sale" && m.date === date);
  const payments = movements.filter((m) => m.type === "client_payment" && m.date === date);
  const byCustomer = new Map();
  sales.forEach((m) => {
    const key = String(m.customerId ?? normalizeName(m.customerName));
    const row = byCustomer.get(key) || { name: m.customerName || "Cliente", quantity: 0, paid: 0, receivable: 0 };
    row.quantity += m.quantity; row.paid += m.paidAtSale || 0; row.receivable += m.amount - (m.paidAtSale || 0); byCustomer.set(key, row);
  });
  payments.forEach((m) => {
    const key = String(m.customerId ?? normalizeName(m.customerName));
    const row = byCustomer.get(key) || { name: m.customerName || "Cliente", quantity: 0, paid: 0, receivable: 0 };
    row.name = m.customerName || row.name; row.paid += m.amount; byCustomer.set(key, row);
  });
  const rows = [...byCustomer.values()].sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
  const paidSales = sales.reduce((sum, m) => sum + (m.paidAtSale || 0), 0);
  const collectedPayments = payments.reduce((sum, m) => sum + m.amount, 0);
  const annotated = sales.reduce((sum, m) => sum + m.amount - (m.paidAtSale || 0), 0);
  const incoming = paidSales + collectedPayments;
  const target = $("daily-report");
  target.className = "report-body";
  target.innerHTML = `<h3 class="daily-report-date">Movimento de ${dateBR(date)}</h3>
    <div class="metrics-grid report-metrics">${metricCard("Entrou no caixa", money(incoming))}${metricCard("Anotado neste dia", money(annotated), annotated > 0)}${metricCard("Vendas", `${sales.reduce((sum, m) => sum + m.quantity, 0)} pastéis`)}</div>
    <h4 class="report-subheading">Por cliente</h4>` + (rows.length ? rows.map((row) => `<div class="daily-customer-card"><div class="daily-customer-name">${escapeHTML(row.name)} <span>${row.quantity} pastel(is)</span></div><div class="daily-customer-values"><span>Entrou: <strong>${money(row.paid)}</strong></span><span>A receber: <strong>${money(row.receivable)}</strong></span></div></div>`).join("") : `<p class="helper">Não há vendas ou recebimentos nesta data.</p>`)
      + (collectedPayments ? `<p class="helper">Inclui ${money(collectedPayments)} recebidos de dívidas antigas nessa data.</p>` : "");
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
      m.customerId = customer.id; m.customerSyncId = customer.syncId; m.customerName = customer.name;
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
  for (const store of ["movements", "customers"]) {
    for (const item of await getAllIncludingDeleted(store)) {
      if (!item.deletedAt) await putRecord(store, { ...item, deletedAt: new Date().toISOString() });
    }
  }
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
function xmlEscape(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
}
function wordParagraph(text, level = 0) {
  const sizes = { 1: 30, 2: 24 };
  const bold = level > 0 ? "<w:b/>" : "";
  const size = sizes[level] ? `<w:sz w:val="${sizes[level]}"/>` : "";
  return `<w:p><w:pPr>${level ? `<w:keepNext/>` : ""}</w:pPr><w:r><w:rPr>${bold}${size}</w:rPr><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
}
function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}
function makeZip(files) {
  const encoder = new TextEncoder();
  const localParts = []; const centralParts = []; let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const u16 = (view, at, value) => view.setUint16(at, value, true);
  const u32 = (view, at, value) => view.setUint32(at, value, true);
  for (const [name, content] of files) {
    const nameBytes = encoder.encode(name); const data = encoder.encode(content); const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length); const lv = new DataView(local.buffer);
    u32(lv, 0, 0x04034b50); u16(lv, 4, 20); u16(lv, 6, 0x0800); u16(lv, 8, 0); u16(lv, 10, dosTime); u16(lv, 12, dosDate);
    u32(lv, 14, crc); u32(lv, 18, data.length); u32(lv, 22, data.length); u16(lv, 26, nameBytes.length); u16(lv, 28, 0); local.set(nameBytes, 30);
    localParts.push(local, data);
    const central = new Uint8Array(46 + nameBytes.length); const cv = new DataView(central.buffer);
    u32(cv, 0, 0x02014b50); u16(cv, 4, 20); u16(cv, 6, 20); u16(cv, 8, 0x0800); u16(cv, 10, 0); u16(cv, 12, dosTime); u16(cv, 14, dosDate);
    u32(cv, 16, crc); u32(cv, 20, data.length); u32(cv, 24, data.length); u16(cv, 28, nameBytes.length); u16(cv, 30, 0); u16(cv, 32, 0); u16(cv, 34, 0); u16(cv, 36, 0); u32(cv, 38, 0); u32(cv, 42, offset); central.set(nameBytes, 46);
    centralParts.push(central); offset += local.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22); const ev = new DataView(end.buffer);
  u32(ev, 0, 0x06054b50); u16(ev, 4, 0); u16(ev, 6, 0); u16(ev, 8, files.length); u16(ev, 10, files.length); u32(ev, 12, centralSize); u32(ev, 16, offset); u16(ev, 20, 0);
  return new Blob([...localParts, ...centralParts, end], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
}
async function downloadWord(title, paragraphs, filename) {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map((p) => wordParagraph(p.text, p.level || 0)).join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body></w:document>`;
  const blob = makeZip([
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ["word/document.xml", documentXml],
  ]);
  const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  showToast(`${title} baixado em Word.`);
}
async function exportDebtorsWord() {
  const movements = await allMovements(); const customers = await getAll("customers");
  const debtors = customers.map((c) => ({ ...c, debt: receivableFor(c.id, movements) })).filter((c) => c.debt > 0).sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
  const lines = [{ text: "RELATÓRIO DE CLIENTES DEVEDORES", level: 1 }, { text: `Gerado em ${dateBR(localDate())}` }, { text: `Total a receber: ${money(debtors.reduce((sum, c) => sum + c.debt, 0))}`, level: 2 }, { text: "" }];
  debtors.forEach((customer) => {
    lines.push({ text: `${customer.name} — saldo atual: ${money(customer.debt)}`, level: 2 });
    const sales = movements.filter((m) => m.type === "sale" && m.customerId === customer.id).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    sales.forEach((sale) => lines.push({ text: `  ${dateBR(sale.date)} · ${sale.quantity} pastel(is) · ${sale.paidAtSale === sale.amount ? "pago na venda" : "anotado"} · ${money(sale.amount)}` }));
    const payments = movements.filter((m) => m.type === "client_payment" && m.customerId === customer.id);
    payments.forEach((payment) => lines.push({ text: `  Recebido em ${dateBR(payment.date)}: ${money(payment.amount)}` }));
    lines.push({ text: "" });
  });
  if (!debtors.length) lines.push({ text: "Não há clientes com dívida em aberto." });
  await downloadWord("Relatório de devedores", lines, `devedores-${localDate()}.docx`);
}
async function exportBakeryWord() {
  const movements = await allMovements(); const purchases = movements.filter((m) => m.type === "purchase"); const payments = movements.filter((m) => m.type === "bakery_payment");
  const dates = [...new Set([...purchases, ...payments].map((m) => m.date))].sort();
  const purchaseQty = purchases.reduce((sum, m) => sum + m.quantity, 0);
  const purchaseCost = purchases.reduce((sum, m) => sum + m.quantity * m.unitCost, 0);
  const paidTotal = payments.reduce((sum, m) => sum + m.amount, 0);
  const lines = [{ text: "RELATÓRIO DA DÍVIDA COM A PADARIA", level: 1 }, { text: `Gerado em ${dateBR(localDate())}` }, { text: `Total de pastéis retirados: ${purchaseQty}`, level: 2 }];
  dates.forEach((date) => {
    const dayPurchases = purchases.filter((m) => m.date === date); const dayPayments = payments.filter((m) => m.date === date);
    dayPurchases.forEach((m) => lines.push({ text: `${dateBR(date)} · Retirada: ${m.quantity} pastel(is) × ${money(m.unitCost)} = ${money(m.quantity * m.unitCost)}` }));
    dayPayments.forEach((m) => lines.push({ text: `${dateBR(date)} · Pagamento à padaria: ${money(m.amount)}` }));
  });
  lines.push({ text: "" }, { text: `Total das retiradas: ${money(purchaseCost)}`, level: 2 }, { text: `Total pago à padaria: ${money(paidTotal)}`, level: 2 }, { text: `Saldo atual devido à padaria: ${money(totals(movements).bakeryDebt)}`, level: 1 });
  if (!dates.length) lines.push({ text: "Não há retiradas ou pagamentos registrados." });
  await downloadWord("Relatório da padaria", lines, `divida-padaria-${localDate()}.docx`);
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
  $("daily-report-date").value = localDate();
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
  $("generate-monthly-report").addEventListener("click", async () => renderMonthly(await allMovements()));
  $("debtor-search").addEventListener("input", renderDebtors);
  $("generate-daily-report").addEventListener("click", async () => {
    const button = $("generate-daily-report");
    button.disabled = true; button.textContent = "Gerando relatório…";
    try {
      renderDailyReport(await allMovements());
      showToast("Relatório diário gerado.");
      $("daily-report").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) { showError(error); }
    finally { button.disabled = false; button.textContent = "Gerar relatório do dia"; }
  });
  $("export-debtors-docx").addEventListener("click", () => exportDebtorsWord().catch(showError));
  $("export-bakery-docx").addEventListener("click", () => exportBakeryWord().catch(showError));
  $("history-month").addEventListener("change", async () => renderHistory(await allMovements()));
  $("edit-form").addEventListener("submit", saveEdit);
  $("reset-data").addEventListener("click", resetAll);
  $("undo-last").addEventListener("click", undoLastMovement);
  $("cloud-login").addEventListener("click", () => authenticateCloud("login"));
  $("cloud-create").addEventListener("click", () => authenticateCloud("signup"));
  $("cloud-sync").addEventListener("click", () => syncCloud(true));
  $("cloud-signout").addEventListener("click", signOutCloud);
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
    renderCloudControls();
    initializeCloud();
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

