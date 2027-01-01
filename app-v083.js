const STORAGE = {
  config: 'cv_mobile_cloud_config_v020',
  inventory: 'cv_mobile_cloud_inventory_v020',
  customers: 'cv_mobile_cloud_customers_v020',
  cloudOrders: 'cv_mobile_cloud_orders_v020',
  pending: 'cv_mobile_cloud_pending_v020',
  draft: 'cv_mobile_cloud_draft_v020',
  lastSync: 'cv_mobile_cloud_last_sync_v020'
};

const $ = (id) => document.getElementById(id);
const load = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));
const money = (value) => new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' }).format(Number(value || 0));
const esc = (value) => String(value ?? '').replace(/[&<>'"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const today = () => new Date().toISOString().slice(0,10);
const plusDays = (days) => { const d = new Date(); d.setDate(d.getDate()+days); return d.toISOString().slice(0,10); };
const uid = () => crypto.randomUUID ? crypto.randomUUID() : `mob-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const isNetworkError = (err) => !navigator.onLine || /fetch|network|offline|failed to fetch/i.test(String(err?.message || err || ''));

let config = load(STORAGE.config, { url:'', key:'' });
let cloudClient = null;
let session = null;
let shop = null;
let inventory = load(STORAGE.inventory, []);
let customers = load(STORAGE.customers, []);
let cloudOrders = load(STORAGE.cloudOrders, []);
let pendingOrders = load(STORAGE.pending, []);
let current = load(STORAGE.draft, null) || newOrder();
let realtimeChannel = null;
let currentPage = 'dashboardPage';
let dashState=null,dashBusy=false;
let reloadTimer = null;
let invoiceRows=[],invoiceScope='',invoiceFile=null,invoiceFileScope='',invoiceDialogId=null,invoiceBusy=false,invoiceProfileReady=false;

function newOrder() {
  return {
    mobile_order_id: `MOB-${today().replaceAll('-','')}-${uid().slice(0,8).toUpperCase()}`,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    customer: { source_customer_id:null, name:'', phone:'', email:'' },
    order_date: today(), due_date: plusDays(7), discount_amount:0,
    tax_mode:'none', tax_rate:0, deposit_amount:0, deposit_method:'Cash',
    notes:'', production_notes:'', items:[], invoice_requested:false
  };
}

function availableFor(item, includeCurrent=true) {
  const onHand = Number(item.on_hand || 0);
  const reserved = Number(item.reserved || 0);
  const pendingLocal = pendingOrders.reduce((sum, order) => sum + (order.items || [])
    .filter(line => String(line.inventory_item_id || '') === String(item.id))
    .reduce((a,line) => a + Number(line.quantity || 0), 0), 0);
  const currentQty = includeCurrent ? (current.items || []).filter(line => String(line.inventory_item_id || '') === String(item.id))
    .reduce((a,line) => a + Number(line.quantity || 0), 0) : 0;
  return Math.max(onHand - reserved - pendingLocal - currentQty, 0);
}

function orderTotals(order) {
  const subtotal = (order.items || []).reduce((sum, line) => sum + Number(line.quantity || 0) * Number(line.unit_price || 0), 0);
  const discount = Math.min(Math.max(Number(order.discount_amount || 0), 0), subtotal);
  const taxable = Math.max(subtotal - discount, 0);
  const rate = Math.max(Number(order.tax_rate || 0), 0);
  let tax = 0, total = taxable;
  if (order.tax_mode === 'included' && rate > 0) tax = taxable * rate / (100 + rate);
  if (order.tax_mode === 'add_to_total' && rate > 0) { tax = taxable * rate / 100; total = taxable + tax; }
  return { subtotal, discount, tax, total };
}

function setCloudStatus(mode, text, detail='') {
  const badge = $('cloudBadge');
  badge.className = `status-pill ${mode}`;
  badge.textContent = text;
  $('syncText').textContent = detail || '';
}

function updateStatus() {
  const lastSync = load(STORAGE.lastSync, '');
  if (!config.url || !config.key) return setCloudStatus('neutral', 'Not configured', 'Open Settings');
  if (!navigator.onLine) return setCloudStatus('offline', 'OFFLINE', lastSync ? `Last sync ${new Date(lastSync).toLocaleTimeString()}` : 'Using cached data');
  if (!session) return setCloudStatus('bad', 'SIGNED OUT', 'Sign in to sync');
  setCloudStatus('live', 'LIVE', lastSync ? `Synced ${new Date(lastSync).toLocaleTimeString()}` : 'Connected');
}

function switchPage(id) {
  currentPage = id;
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === id));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.page === id));
  if (id === 'dashboardPage') { renderDashboard(); loadDashboard(); }
  if (id === 'inventoryPage') renderInventory();
  if (id === 'orderPage') renderOrder();
  if (id === 'savedPage') renderOrdersPage();
  if (id === 'customerPage') renderCustomerPage();
  if (id === 'settingsPage') renderSettings();
  if (id === 'purchasePage') { renderPurchase(); loadPurchases(); }
  if (id === 'supplyPage') { renderSupplies(); loadSupplies(); }
}

document.querySelectorAll('.nav-btn').forEach(b => b.addEventListener('click', () => switchPage(b.dataset.page)));

async function configureClient() {
  if (!config.url || !config.key || !window.supabase?.createClient) {
    cloudClient = null; session = null; shop = null; clearInvoiceState(); updateStatus(); return;
  }
  try {
    if (realtimeChannel && cloudClient) await cloudClient.removeChannel(realtimeChannel).catch(() => {});
    realtimeChannel=null; clearInvoiceState();
    cloudClient = window.supabase.createClient(config.url.trim(), config.key.trim(), {
      auth:{ persistSession:true, autoRefreshToken:true, detectSessionInUrl:true }
    });
    cloudClient.auth.onAuthStateChange((_event, newSession) => {
      if(session?.user?.id!==newSession?.user?.id)clearInvoiceState();
      session = newSession;
      renderSupplies();
      renderDashboard();
      updateStatus();
      renderSettings();
      if (session && navigator.onLine) scheduleReload(100);
    });
    const { data, error } = await cloudClient.auth.getSession();
    if (error) throw error;
    session = data.session;
    updateStatus();
    renderSettings();
    if (session && navigator.onLine) await reloadCloudData();
  } catch (err) {
    console.error(err);
    setCloudStatus('bad', 'Connection error', 'Check Settings');
  }
}

async function reloadCloudData() {
  if (!cloudClient || !session || !navigator.onLine) { updateStatus(); return false; }
  setCloudStatus('neutral', 'SYNCING', 'Refreshing cloud data');
  try {
    const { data: shopRows, error: shopError } = await cloudClient.from('cv_shops').select('id,name').limit(1);
    if (shopError) throw shopError;
    if (!shopRows?.length) throw new Error('Signed in, but this account is not linked to a CV Inventory shop.');
    shop = shopRows[0];setCustomerScope();
    if(invoiceScope!==signedInvoiceScope())clearInvoiceState();
    await syncCustomerRequests();
    const [invRes, custRes, orderRes, reqRes, histRes] = await Promise.all([
      cloudClient.from('cv_inventory_items').select('*').eq('is_active', true).order('name'),
      cloudClient.from('cv_customers').select('*').eq('is_active', true).order('name'),
      cloudClient.from('cv_mobile_orders').select('id,mobile_order_id,customer_name,order_date,due_date,total_amount,sync_status,desktop_order_number,desktop_status,customer_request_id,created_at').order('created_at',{ascending:false}).limit(50),
      cloudClient.from('cv_mobile_customer_requests').select('*').order('created_at',{ascending:false}).limit(1000),
      cloudClient.from('cv_customer_history').select('desktop_customer_id,mobile_history,outstanding_balance').limit(1000)
    ]);
    if (invRes.error) throw invRes.error;
    if (custRes.error) throw custRes.error;
    if (orderRes.error) throw orderRes.error;
    if (reqRes.error) throw reqRes.error;
    if (histRes.error) throw histRes.error;
    acceptCustomerRequests(reqRes.data||[]);
    inventory = invRes.data || [];
    const historyById=new Map((histRes.data||[]).map(h=>[String(h.desktop_customer_id),h]));
    customers = (custRes.data || []).map(c=>({...c,...historyById.get(String(c.desktop_customer_id))}));
    cloudOrders = orderRes.data || [];
    await refreshInvoiceMetadata();
    await loadSupplies();
    save(STORAGE.inventory, inventory); save(STORAGE.customers, customers); save(STORAGE.cloudOrders, cloudOrders);
    save(STORAGE.lastSync, new Date().toISOString());
    await subscribeRealtime();
    updateStatus();
    renderInventory(); renderCustomers(); renderOrdersPage();if(currentPage==='customerPage')renderCustomerPage();
    if (currentPage === 'purchasePage') { renderPurchase(); loadPurchases(); }
    await syncPendingOrders();
    await loadDashboard();
    return true;
  } catch (err) {
    console.error(err);
    if (isNetworkError(err) && !navigator.onLine) updateStatus();
    else setCloudStatus('bad', 'SYNC ERROR', err.message || 'Unable to load cloud data');
    return false;
  }
}

async function subscribeRealtime() {
  if (!cloudClient || !session || !shop) return;
  if (realtimeChannel) return;
  realtimeChannel = cloudClient.channel(`cv-mobile-${shop.id}`)
    .on('postgres_changes',{event:'*',schema:'public',table:'cv_inventory_items',filter:`shop_id=eq.${shop.id}`},() => scheduleReload(250))
    .on('postgres_changes',{event:'*',schema:'public',table:'cv_customers',filter:`shop_id=eq.${shop.id}`},() => scheduleReload(250))
    .on('postgres_changes',{event:'*',schema:'public',table:'cv_mobile_customer_requests',filter:`shop_id=eq.${shop.id}`},() => scheduleReload(250))
    .on('postgres_changes',{event:'*',schema:'public',table:'cv_mobile_orders',filter:`shop_id=eq.${shop.id}`},() => scheduleReload(250))
    .on('postgres_changes',{event:'*',schema:'public',table:'cv_mobile_purchases',filter:`shop_id=eq.${shop.id}`},() => { if(currentPage==='purchasePage')loadPurchases(); if(currentPage==='dashboardPage')loadDashboard(); })
    .on('postgres_changes',{event:'*',schema:'public',table:'cv_supply_items',filter:`shop_id=eq.${shop.id}`},() => {loadSupplies(); if(currentPage==='dashboardPage')loadDashboard();})
    .on('postgres_changes',{event:'*',schema:'public',table:'cv_supply_actions',filter:`shop_id=eq.${shop.id}`},() => {loadSupplies(); if(currentPage==='dashboardPage')loadDashboard();})
    .subscribe();
}

function scheduleReload(ms=300) {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => reloadCloudData(), ms);
}

function renderInventory() {
  const items = inventory || [];
  $('itemCount').textContent = items.length;
  $('unitCount').textContent = items.reduce((a,i) => a + Number(i.on_hand || 0), 0);
  $('availableCount').textContent = items.reduce((a,i) => a + availableFor(i), 0);
  $('lowCount').textContent = items.filter(i => availableFor(i) <= Number(i.minimum_quantity || 0)).length;
  const q = $('inventorySearch').value.trim().toLowerCase();
  const filter = $('stockFilter').value;
  const filtered = items.filter(i => {
    const hay = [i.sku,i.name,i.category,i.brand,i.color,i.size,i.location].join(' ').toLowerCase();
    const available = availableFor(i);
    const min = Number(i.minimum_quantity || 0);
    return hay.includes(q) && (filter === 'all' || filter === 'available' && available > 0 || filter === 'low' && available > 0 && available <= min || filter === 'out' && available <= 0);
  });
  $('inventoryList').innerHTML = filtered.length ? filtered.map(inventoryCard).join('') : `<div class="empty">${items.length ? 'No matching inventory.' : 'No cloud inventory yet. Use Settings to connect and bootstrap your snapshot.'}</div>`;
  document.querySelectorAll('[data-add-inventory]').forEach(btn => btn.onclick = () => addInventoryItem(btn.dataset.addInventory));
}

function inventoryCard(i) {
  const available = availableFor(i), onHand = Number(i.on_hand||0), reserved = Number(i.reserved||0), min = Number(i.minimum_quantity||0);
  const cls = available <= 0 ? 'bad' : available <= min ? 'warn' : 'good';
  return `<article class="inventory-item"><div class="row"><div class="grow"><h3>${esc(i.name)}${i.color?` — ${esc(i.color)}`:''}${i.size?` ${esc(i.size)}`:''}</h3><div class="muted small">${esc(i.sku||'No SKU')} • ${esc(i.category||'Uncategorized')} • ${esc(i.location||'No location')}</div></div><button class="btn" data-add-inventory="${i.id}" ${available<=0?'disabled':''}>Add</button></div><div class="meta"><span class="chip">On hand: ${onHand}</span>${reserved?`<span class="chip warn">Reserved: ${reserved}</span>`:''}<span class="chip ${cls}">Available: ${available}</span><span class="chip">${money(i.selling_price)}</span></div></article>`;
}

function renderCustomers() {
  const sel = $('customerSelect');
  const list=customerChoices();
  sel.innerHTML='<option value="">Walk-in / New customer</option>'+list.map(c=>`<option value="${esc(c.key)}">${esc(c.name)}${c.pending?' (waiting for PC)':''}${c.phone?` — ${esc(c.phone)}`:''}</option>`).join('');
  const key=current.customer?.mobile_customer_id?'req:'+current.customer.mobile_customer_id:current.customer?.source_customer_id?'pc:'+current.customer.source_customer_id:'';
  const matching=list.find(c=>c.key===key);
  if(key&&!matching){
    // Keep the stable identity through acknowledgment and list refresh.
    const request=customerRequestRows().find(r=>r.id===current.customer?.mobile_customer_id);
    const linked=list.find(c=>request?.desktop_customer_id&&String(c.desktop_customer_id)===String(request.desktop_customer_id));
    if(linked){current.customer.source_customer_id=linked.desktop_customer_id;}
    const unavailable=customerUnavailableReason(current);
    sel.innerHTML+=`<option value="${esc(key)}">${esc(current.customer.name||'Selected customer')} (${unavailable?'unavailable — choose another':'linked'})</option>`;
  }
  sel.value=key;
  ['customerName','customerPhone','customerEmail'].forEach(id=>$(id).readOnly=!!key);
}
$('customerSelect').onchange=(e)=>selectOrderCustomer(customerChoices().find(c=>c.key===e.target.value));
function captureOrder() {
  current.customer.name = $('customerName').value.trim();
  current.customer.phone = $('customerPhone').value.trim();
  current.customer.email = $('customerEmail').value.trim();
  current.order_date = $('orderDate').value || today(); current.due_date = $('dueDate').value || '';
  current.discount_amount = Number($('discount').value || 0); current.tax_mode = $('taxMode').value;
  current.tax_rate = Number($('taxRate').value || 0); current.deposit_amount = Number($('deposit').value || 0);
  current.deposit_method = $('depositMethod').value; current.notes = $('orderNotes').value; current.production_notes = $('productionNotes').value;
  current.invoice_requested=!!$('invoiceOnSubmit').checked;
  current.updated_at = new Date().toISOString(); save(STORAGE.draft, current);
}

function fillOrderForm() {
  renderCustomers();
  $('customerName').value = current.customer?.name || ''; $('customerPhone').value = current.customer?.phone || ''; $('customerEmail').value = current.customer?.email || '';
  $('orderDate').value = current.order_date || today(); $('dueDate').value = current.due_date || '';
  $('discount').value = current.discount_amount || 0; $('taxMode').value = current.tax_mode || 'none'; $('taxRate').value = current.tax_rate || 0;
  $('deposit').value = current.deposit_amount || 0; $('depositMethod').value = current.deposit_method || 'Cash';
  $('orderNotes').value = current.notes || ''; $('productionNotes').value = current.production_notes || '';
  $('invoiceOnSubmit').checked=!!current.invoice_requested;
  $('orderIdText').textContent = current.mobile_order_id;
  renderLines(); renderSummary();
}

function renderOrder() { fillOrderForm(); }
function renderLines() {
  $('orderLines').innerHTML = current.items.length ? current.items.map((line,idx) => `<div class="line"><div><strong>${esc(line.description)}</strong><div class="muted small">${esc(line.sku||'Custom line')} • Qty ${line.quantity} × ${money(line.unit_price)}</div><div class="toolbar"><button class="btn secondary" data-edit-line="${idx}">Edit</button><button class="btn danger" data-remove-line="${idx}">Remove</button></div></div><div class="line-total">${money(Number(line.quantity)*Number(line.unit_price))}</div></div>`).join('') : '<div class="empty">No items yet.</div>';
  document.querySelectorAll('[data-edit-line]').forEach(btn => btn.onclick = () => openLine(Number(btn.dataset.editLine)));
  document.querySelectorAll('[data-remove-line]').forEach(btn => btn.onclick = () => { current.items.splice(Number(btn.dataset.removeLine),1); captureOrder(); renderLines(); renderSummary(); renderInventory(); });
}
function renderSummary() {
  captureOrder(); const t = orderTotals(current);
  $('orderSummary').innerHTML = `<div class="summary-row"><span>Subtotal</span><span>${money(t.subtotal)}</span></div><div class="summary-row"><span>Discount</span><span>-${money(t.discount)}</span></div><div class="summary-row"><span>${current.tax_mode==='included'?'Included Tax':'Tax'}</span><span>${money(t.tax)}</span></div><div class="summary-row total"><span>Total</span><span>${money(t.total)}</span></div><div class="summary-row"><span>Deposit</span><span>${money(Math.min(Number(current.deposit_amount||0),t.total))}</span></div>`;
}
['discount','taxRate','deposit'].forEach(id => $(id).oninput = renderSummary);
$('taxMode').onchange = renderSummary;
$('invoiceOnSubmit').onchange=captureOrder;
['customerName','customerPhone','customerEmail','orderDate','dueDate','orderNotes','productionNotes','depositMethod'].forEach(id => $(id).oninput = captureOrder);

function openLine(index=null, preset=null) {
  const line = index !== null ? current.items[index] : (preset || { inventory_item_id:null, desktop_item_id:null, sku:'', description:'', quantity:1, unit_price:0 });
  $('lineIndex').value = index === null ? '' : index; $('lineInventoryId').value = line.inventory_item_id || ''; $('lineDesktopId').value = line.desktop_item_id || '';
  $('lineSku').value = line.sku || ''; $('lineDescription').value = line.description || ''; $('lineQuantity').value = line.quantity || 1; $('linePrice').value = line.unit_price || 0;
  const inv = inventory.find(i => i.id === line.inventory_item_id);
  $('lineAvailability').textContent = inv ? `Current available: ${availableFor(inv,false)}` : 'Custom line — no inventory reservation';
  $('lineDialogTitle').textContent = index === null ? 'Add Order Line' : 'Edit Order Line'; $('lineDialog').showModal();
}

$('lineForm').onsubmit = (e) => {
  e.preventDefault();
  const idx = $('lineIndex').value === '' ? null : Number($('lineIndex').value);
  const line = { inventory_item_id:$('lineInventoryId').value || null, desktop_item_id:$('lineDesktopId').value || null, sku:$('lineSku').value.trim(), description:$('lineDescription').value.trim(), quantity:Math.max(Number($('lineQuantity').value||1),1), unit_price:Math.max(Number($('linePrice').value||0),0) };
  if (!line.description) return;
  if (line.inventory_item_id) {
    const inv = inventory.find(i => i.id === line.inventory_item_id);
    const oldQty = idx !== null && current.items[idx]?.inventory_item_id === line.inventory_item_id ? Number(current.items[idx].quantity||0) : 0;
    const allowed = availableFor(inv,false) + oldQty;
    if (line.quantity > allowed) return alert(`Only ${allowed} currently available for ${line.description}.`);
  }
  if (idx === null) current.items.push(line); else current.items[idx] = line;
  captureOrder(); renderLines(); renderSummary(); renderInventory(); $('lineDialog').close();
};

function addInventoryItem(id) {
  const item = inventory.find(i => i.id === id); if (!item) return;
  openLine(null,{ inventory_item_id:item.id, desktop_item_id:item.desktop_item_id, sku:item.sku||'', description:[item.name,item.color,item.size].filter(Boolean).join(' '), quantity:1, unit_price:Number(item.selling_price||0) });
}

function renderPicker() {
  const q = $('pickerSearch').value.toLowerCase();
  const rows = inventory.filter(i => [i.sku,i.name,i.color,i.size,i.category].join(' ').toLowerCase().includes(q));
  $('pickerList').innerHTML = rows.map(i => `<div class="picker-row" data-pick="${i.id}"><strong>${esc(i.name)} ${esc(i.color||'')} ${esc(i.size||'')}</strong><div class="muted small">${esc(i.sku||'No SKU')} • Available ${availableFor(i)} • ${money(i.selling_price)}</div></div>`).join('') || '<div class="empty">No matches.</div>';
  document.querySelectorAll('[data-pick]').forEach(row => row.onclick = () => { $('inventoryPicker').close(); addInventoryItem(row.dataset.pick); });
}
$('addInventoryBtn').onclick = () => { $('pickerSearch').value=''; renderPicker(); $('inventoryPicker').showModal(); };
$('addCustomBtn').onclick = () => openLine(); $('pickerSearch').oninput = renderPicker; $('closePickerBtn').onclick = () => $('inventoryPicker').close();

function resetOrder(confirmFirst=true) {
  if (confirmFirst && current.items.length && !confirm('Clear the current order and start a new one?')) return;
  current = newOrder(); save(STORAGE.draft,current); renderOrder(); renderInventory();
}
$('newOrderBtn').onclick = () => resetOrder(true);

async function submitCurrentOrder() {
  captureOrder();
  if (!current.items.length) return alert('Add at least one order item first.');
  const payload = JSON.parse(JSON.stringify(current));
  if(payload.invoice_requested){
    const scope=signedInvoiceScope()||activeScope();
    if(!scope)return alert('Sign in to the CV shop before queuing an invoice order.');
    payload.invoice_scope=scope;
  }
  const unavailable=customerUnavailableReason(payload);
  if(unavailable)return alert(unavailable); // Keep the draft intact so a different customer can be selected.
  if (payload.customer?.mobile_customer_id) await syncCustomerRequests();
  const customerWait=orderCustomerWaitReason(payload);
  if(customerWait){queueOfflineOrder(payload,customerWait);resetOrder(false);switchPage('savedPage');return;}
  if (!navigator.onLine || !cloudClient || !session) {
    queueOfflineOrder(payload, 'Waiting for internet / sign-in'); resetOrder(false); switchPage('savedPage'); return;
  }
  $('submitOrderBtn').disabled = true; $('submitOrderBtn').textContent = 'Submitting...';
  try {
    const { data, error } = await cloudClient.rpc(orderSubmitRpc(payload),{p_order:payload});
    if (error) throw error;
    alert(`Order submitted to cloud.\n${data?.mobile_order_id || payload.mobile_order_id}`);
    resetOrder(false); await reloadCloudData(); switchPage('savedPage');
    if(data?.invoice?.id)await openInvoice(data.invoice.id);
  } catch (err) {
    if (isNetworkError(err)) { queueOfflineOrder(payload, err.message || 'Network unavailable'); resetOrder(false); switchPage('savedPage'); }
    else alert(`Order was not submitted:\n${err.message || err}`);
  } finally { $('submitOrderBtn').disabled=false; $('submitOrderBtn').textContent='Submit Order'; }
}
$('submitOrderBtn').onclick = submitCurrentOrder;

function queueOfflineOrder(order, reason='Offline') {
  const existing = pendingOrders.find(o => o.mobile_order_id === order.mobile_order_id);
  if (!existing) pendingOrders.push({...order, queued_at:new Date().toISOString(), last_error:reason});
  save(STORAGE.pending,pendingOrders); renderOrdersPage(); updateStatus();
}

let syncingPending = false;
async function syncPendingOrders() {
  if (syncingPending || !navigator.onLine || !cloudClient || !session || !pendingOrders.length) { renderOrdersPage(); return; }
  syncingPending = true;
  let changed = false;
  try {
    await syncCustomerRequests();
    for (const order of [...pendingOrders]) {
      try {
        if(order.invoice_requested&&order.invoice_scope!==signedInvoiceScope())throw new Error('Invoice order belongs to another sign-in or shop.');
        const reason=orderCustomerWaitReason(order);if(reason)throw new Error(reason);
        const { error } = await cloudClient.rpc(orderSubmitRpc(order),{p_order:order});
        if (error) throw error;
        pendingOrders = pendingOrders.filter(o => o.mobile_order_id !== order.mobile_order_id);
        save(STORAGE.pending,pendingOrders); changed = true;
      } catch (err) {
        pendingOrders = pendingOrders.map(o => o.mobile_order_id === order.mobile_order_id ? {...o,last_error:err.message || String(err)} : o);
        save(STORAGE.pending,pendingOrders);
        if (isNetworkError(err)) break;
      }
    }
    renderOrdersPage(); renderInventory();
    if (changed) await reloadCloudData();
  } finally { syncingPending = false; }
}

function renderOrdersPage() {
  $('pendingCount').textContent = pendingOrders.length;
  $('pendingOrders').innerHTML = pendingOrders.length ? pendingOrders.map((o,idx) => { const t=orderTotals(o); return `<article class="order-card"><div class="row"><div class="grow"><h3>${esc(o.mobile_order_id)}</h3><div class="muted small">${esc(o.customer?.name||'Walk-in')} • ${money(t.total)} • ${o.items.length} line(s)</div>${o.invoice_requested?'<span class="chip">Invoice requested</span>':''}${o.last_error?`<div class="small" style="color:#ffd473">${esc(o.last_error)}</div>`:''}</div><button class="btn danger" data-delete-pending="${idx}">Remove</button></div></article>`; }).join('') : '<div class="empty">No offline orders waiting to sync.</div>';
  document.querySelectorAll('[data-delete-pending]').forEach(btn => btn.onclick = () => { if(confirm('Remove this queued order from the tablet?')) { pendingOrders.splice(Number(btn.dataset.deletePending),1); save(STORAGE.pending,pendingOrders); renderOrdersPage(); renderInventory(); } });
  $('cloudOrders').innerHTML = cloudOrders.length ? cloudOrders.map(o => `<article class="order-card"><div class="row"><div class="grow"><h3>${esc(o.mobile_order_id)}</h3><div class="muted small">${esc(o.customer_name||'Walk-in')} • ${money(o.total_amount)} • ${esc(o.order_date||'')}</div><div class="meta"><span class="chip ${o.sync_status==='synced_to_desktop'?'good':o.sync_status==='cancelled'?'bad':'warn'}">${esc(o.sync_status.replaceAll('_',' '))}</span>${o.desktop_order_number?`<span class="chip">PC: ${esc(o.desktop_order_number)}</span>`:''}${o.desktop_status?`<span class="chip">${esc(o.desktop_status)}</span>`:''}${o.customer_request_id&&customerRequestRows().some(r=>r.id===o.customer_request_id&&['conflict','deleted','dismissed'].includes(r.status)&&['submitted','importing'].includes(o.sync_status))?'<span class="chip bad">Customer review needed</span>':''}</div></div>${o.sync_status==='submitted'&&!invoiceForOrder(o.id)?`<button class="btn danger" data-cancel-cloud="${o.id}">Cancel</button>`:''}</div>${invoiceOrderControls(o)}</article>`).join('') : '<div class="empty">No cloud orders yet.</div>';
  renderInvoiceHistory();
  document.querySelectorAll('[data-order-invoice]').forEach(btn=>btn.onclick=()=>requestOrderInvoice(btn.dataset.orderInvoice));
  document.querySelectorAll('[data-invoice-open]').forEach(btn=>btn.onclick=()=>openInvoice(btn.dataset.invoiceOpen));
  document.querySelectorAll('[data-cancel-cloud]').forEach(btn => btn.onclick = async () => { if (!confirm('Cancel this cloud order before the PC receives it?')) return; try { const {error}=await cloudClient.rpc('cv_cancel_mobile_order',{p_order_id:btn.dataset.cancelCloud}); if(error)throw error; await reloadCloudData(); } catch(err){ alert(err.message||err); } });
}
$('syncQueueBtn').onclick = async()=>{await reloadCloudData();await syncPendingOrders();};

function renderSettings() {
  $('supabaseUrl').value = config.url || ''; $('supabaseKey').value = config.key || '';
  const signed = !!session?.user;
  $('signedInBox').classList.toggle('hidden',!signed); $('signInBox').classList.toggle('hidden',signed);
  if (signed) $('signedInEmail').textContent = session.user.email || 'Signed in';
  $('offlineInfo').textContent = `Cached inventory: ${inventory.length} • Cached customers: ${customers.length} • Customer requests: ${customerRequestRows().filter(customerRequestNeedsAttention).length} • Pending offline orders: ${pendingOrders.length}`;
}

$('saveCloudConfigBtn').onclick = async () => {
  const url = $('supabaseUrl').value.trim().replace(/\/$/,''); const key = $('supabaseKey').value.trim();
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) return alert('Enter the Supabase Project URL from your project settings.');
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return alert('Enter the Supabase publishable key, not a secret or service key.');
  config={url,key}; save(STORAGE.config,config); await configureClient(); alert('Cloud connection saved on this device.');
};
$('clearCloudConfigBtn').onclick = async () => { if(!confirm('Remove the Supabase connection from this tablet? Cached data and queued orders will remain.'))return; if(cloudClient)await cloudClient.auth.signOut().catch(()=>{}); localStorage.removeItem(STORAGE.config); config={url:'',key:''}; cloudClient=null;session=null;shop=null;clearCustomerScope();clearInvoiceState();dashState=null;renderSupplies();renderDashboard();updateStatus();renderSettings(); };
$('signInBtn').onclick = async () => { if(!cloudClient)return alert('Save the Supabase connection first.'); const email=$('loginEmail').value.trim(),password=$('loginPassword').value; if(!email||!password)return alert('Enter your email and password.'); try { const {data,error}=await cloudClient.auth.signInWithPassword({email,password}); if(error)throw error; session=data.session; await reloadCloudData(); alert('Signed in.'); } catch(err){alert(err.message||err);} };
$('signOutBtn').onclick = async () => { if(cloudClient){if(realtimeChannel)await cloudClient.removeChannel(realtimeChannel).catch(()=>{});realtimeChannel=null;await cloudClient.auth.signOut();} session=null;shop=null;clearCustomerScope();clearInvoiceState();dashState=null;renderSupplies();renderDashboard();updateStatus();renderSettings(); };

function readJson(file) { return new Promise((resolve,reject) => { const r=new FileReader(); r.onload=()=>{try{resolve(JSON.parse(r.result));}catch(e){reject(e);}}; r.onerror=reject; r.readAsText(file); }); }
$('importSnapshotBtn').onclick = () => $('snapshotFile').click();
$('snapshotFile').onchange = async (e) => {
  const file=e.target.files[0]; e.target.value=''; if(!file)return;
  if(!cloudClient||!session||!navigator.onLine)return alert('Connect and sign in while online first.');
  try {
    const payload=await readJson(file);
    if(payload.format!=='CV_INVENTORY_MOBILE_SNAPSHOT'||Number(payload.schema_version)!==1)throw new Error('This is not a compatible CV Inventory Mobile Snapshot.');
    setCloudStatus('neutral','SYNCING','Uploading desktop snapshot');
    const {data,error}=await cloudClient.rpc('cv_sync_snapshot',{p_payload:payload});
    if(error)throw error;
    await reloadCloudData(); alert(`Cloud seeded with ${data.inventory_count} inventory items and ${data.customer_count} customers.`);
  } catch(err){alert(`Snapshot upload failed:\n${err.message||err}`);updateStatus();}
};
$('forceSyncBtn').onclick = reloadCloudData; $('refreshBtn').onclick = reloadCloudData;
$('inventorySearch').oninput = renderInventory; $('stockFilter').onchange = renderInventory;

window.addEventListener('online', async () => { updateStatus(); if(session) { await reloadCloudData(); await syncPendingOrders(); } });
window.addEventListener('offline', () => updateStatus());

if ('serviceWorker' in navigator) window.addEventListener('load',() => navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'}).catch(console.error));

// Purchases are recorded only as requests; PC approval is required to receive stock.
const purchasePendingKey='cv_mobile_purchase_unconfirmed_v021';
let purchasePending=load(purchasePendingKey,null);
let purchaseLines=[];
let receiptDraft=null,receiptProcessing=false;
const MAX_RECEIPT_BYTES=1024*1024;
function receiptScope(){return shop&&session?{shop:shop.id,user:session.user?.id||'',url:config.url}:null;}
async function receiptHash(jpeg){
  const bytes=Uint8Array.from(atob(jpeg),c=>c.charCodeAt(0));
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
}
function sameReceiptScope(scope){const now=receiptScope();return now&&scope&&scope.shop===now.shop&&scope.user===now.user&&scope.url===now.url;}
function renderReceipt(){
  const visible=receiptDraft&&sameReceiptScope(receiptDraft.scope);
  $('receiptPreviewBox').classList.toggle('hidden',!visible);
  $('removeReceipt').classList.toggle('hidden',!receiptDraft);
  $('scanReceipt').classList.toggle('hidden',!visible);
  if(!visible && $('receiptOCRDialog').open) $('receiptOCRDialog').close();
  if(visible){if(receiptDraft.mime==='application/pdf'){$('receiptPreview').removeAttribute('src');$('receiptPreviewBox').classList.add('hidden');$('receiptMessage').textContent='PDF ready · '+Math.ceil(receiptDraft.size/1024)+' KB. Open scanner to preview all pages.';}else{$('receiptPreview').src='data:image/jpeg;base64,'+receiptDraft.jpeg;$('receiptMessage').textContent='Ready to attach · '+Math.ceil(receiptDraft.size/1024)+' KB. Check the photo is readable.';}}
  else{$('receiptPreview').removeAttribute('src');$('receiptMessage').textContent=receiptDraft?'Photo belongs to a different sign-in. Remove it or return to the original account.':'';}
  $('submitPurchase').disabled=receiptProcessing;
}
async function compressReceipt(file){
  if(!file||file.size>30*1024*1024)throw new Error('Select a receipt photo under 30 MB.');
  const url=URL.createObjectURL(file);
  try{
    const img=new Image();
    await new Promise((resolve,reject)=>{img.onload=resolve;img.onerror=()=>reject(new Error('Unable to read photo. Try taking a new picture or choose a JPEG/PNG.'));img.src=url;});
    const canvas=document.createElement('canvas');
    const original=Math.max(img.naturalWidth,img.naturalHeight);
    if(!original)throw new Error('Invalid photo.');
    for(const maxDim of [3600,3000,2400,1800]){
      const scale=Math.min(1,maxDim/original);
      canvas.width=Math.max(1,Math.round(img.naturalWidth*scale));
      canvas.height=Math.max(1,Math.round(img.naturalHeight*scale));
      const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,0,0,canvas.width,canvas.height);
      for(const quality of [.90,.82,.72,.62]){
        const uri=canvas.toDataURL('image/jpeg',quality);
        if(!uri.startsWith('data:image/jpeg;base64,'))throw new Error('Photo compression failed.');
        const jpeg=uri.split(',')[1],size=Math.floor(jpeg.length*3/4)-(jpeg.endsWith('==')?2:jpeg.endsWith('=')?1:0);
        if(size>0&&size<=MAX_RECEIPT_BYTES)return {jpeg,size};
      }
    }
    throw new Error('Photo could not be compressed. Retake the receipt with a tighter crop.');
  }finally{URL.revokeObjectURL(url);}
}
async function selectReceipt(input){
  const file=input.files?.[0];input.value='';
  if(!file||receiptProcessing||purchasePending)return;
  const scope=receiptScope();if(!scope)return alert('Sign in to your CV shop before attaching a receipt.');
  receiptProcessing=true;renderReceipt();$('receiptMessage').textContent='Preparing receipt…';
  try{
    let photo;
    if(file.type==='application/pdf'||/\.pdf$/i.test(file.name||'')){
      if(file.size>MAX_RECEIPT_BYTES)throw new Error('Mobile PDF limit is 1 MiB. Use the desktop for larger PDFs.');
      const bytes=new Uint8Array(await file.arrayBuffer());let binary='';for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
      const pdf=btoa(binary);const doc=await CVReceiptPDF.open(pdf);try{photo={pdf,mime:'application/pdf',size:bytes.length};}finally{await doc.destroy();}
    }else photo=await compressReceipt(file);
    if(!sameReceiptScope(scope))throw new Error('Sign-in changed; choose the receipt again.');
    receiptDraft={...photo,scope};
  }catch(e){alert(e.message||'Unable to prepare the receipt.');}
  finally{receiptProcessing=false;renderReceipt();}
}
$('takeReceipt').onclick=()=>{if(!receiptProcessing)$('receiptCamera').click();};
$('chooseReceipt').onclick=()=>{if(!receiptProcessing)$('receiptPicker').click();};
$('receiptCamera').onchange=()=>selectReceipt($('receiptCamera'));
$('receiptPicker').onchange=()=>selectReceipt($('receiptPicker'));
$('removeReceipt').onclick=()=>{receiptDraft=null;renderReceipt();};
$('purchaseDate').value=today();
function purchaseKind(){return $('purchaseKind').value||'inventory';}
function purchaseChoices(){return purchaseKind()==='supply'?visibleSupplies():purchaseKind()==='inventory'?inventory:[];}
function renderPurchase() {
  const selected=$('purchasePicker').value,kind=purchaseKind(),choices=purchaseChoices();
  const tracked=kind==='inventory'||kind==='supply';
  $('purchasePickerLabel').classList.toggle('hidden',!tracked);
  $('purchaseSkuLabel').classList.toggle('hidden',!tracked);
  $('purchaseCategoryLabel').classList.toggle('hidden',tracked);
  $('purchasePicker').innerHTML='<option value="">New / unlisted SKU</option>'+choices.map(i=>`<option value="${esc(i.id)}">${esc([i.sku,i.name,i.color,i.size,i.unit].filter(Boolean).join(' — '))}</option>`).join('');
  if (choices.some(i=>i.id===selected)) $('purchasePicker').value=selected;
  $('purchaseFormPanel').classList.toggle('hidden',!!purchasePending);
  $('purchaseRetryPanel').classList.toggle('hidden',!purchasePending);
  $('receiptRetryHint').textContent=purchasePending?.receipt?'Receipt file is included in the saved retry copy.':'';
  renderPurchaseLines();renderReceipt();
}
$('purchaseKind').onchange=()=>{
  $('purchasePicker').value='';$('purchaseSku').value='';$('purchaseDescription').value='';$('purchaseCategory').value='';
  renderPurchase();
};
$('purchasePicker').onchange=()=>{
  const item=purchaseChoices().find(i=>i.id===$('purchasePicker').value);
  $('purchaseSku').value=item?.sku||'';
  $('purchaseDescription').value=item?[item.name,item.color,item.size].filter(Boolean).join(' '):'';
};
function numericInput(id) {
  const raw=$(id).value;
  const v=Number(raw||0);
  if (!Number.isFinite(v)||v<0||v>10000000) throw new Error('Enter a valid nonnegative amount.');
  return Math.round(v*100)/100;
}
function purchaseMessage(message='',retry=false) {
  const el=$(retry?'purchaseRetryMessage':'purchaseMessage');
  el.textContent=message;el.classList.toggle('hidden',!message);
}
function renderPurchaseLines() {
  $('purchaseLines').innerHTML=purchaseLines.map((l,i)=>`<div class="line"><div><strong>${esc(({inventory:'Inventory',supply:'Supply',expense:'Expense',equipment:'Equipment'})[l.kind||'inventory'])} · ${esc([l.sku,l.description].filter(Boolean).join(' — '))}</strong><div class="muted">${l.quantity} × ${money(l.unit_cost)}</div><button class="btn danger" data-remove-purchase="${i}">Remove</button></div><strong>${money(l.quantity*l.unit_cost)}</strong></div>`).join('');
  document.querySelectorAll('[data-remove-purchase]').forEach(b=>b.onclick=()=>{purchaseLines.splice(Number(b.dataset.removePurchase),1);renderPurchaseLines();});
  const subtotal=purchaseLines.reduce((t,l)=>t+l.quantity*l.unit_cost,0);
  let total=subtotal;
  try { total+=numericInput('purchaseTax')+numericInput('purchaseShipping')-numericInput('purchaseDiscount'); } catch {}
  $('purchaseTotal').textContent='Total: '+money(total);
  $('purchaseLineHint').textContent=purchaseLines.length?purchaseLines.length+' purchase line(s) added. Add another item or submit below.':'Add each item as a purchase line before submitting.';
}
['purchaseTax','purchaseShipping','purchaseDiscount'].forEach(id=>$(id).oninput=renderPurchaseLines);
$('addPurchaseLine').onclick=()=>{
  try {
    const kind=purchaseKind(),tracked=kind==='inventory'||kind==='supply',item=purchaseChoices().find(i=>i.id===$('purchasePicker').value);
    const sku=tracked?$('purchaseSku').value.trim():'',description=$('purchaseDescription').value.trim(),qty=Number($('purchaseQty').value);
    if((tracked&&!sku)||!description||!Number.isInteger(qty)||qty<1||qty>100000||$('purchaseCost').value==='')throw new Error('Enter description, quantity, unit cost and SKU for tracked stock.');
    if(item && sku!==item.sku) throw new Error('SKU must match the selected item. Choose New / unlisted SKU to enter a new one.');
    purchaseLines.push({kind,desktop_item_id:kind==='inventory'?item?.desktop_item_id||null:null,supply_id:kind==='supply'?item?.id||null:null,sku,description,category:tracked?'':$('purchaseCategory').value.trim(),quantity:qty,unit_cost:numericInput('purchaseCost')});
    $('purchasePicker').value='';$('purchaseSku').value='';$('purchaseDescription').value='';$('purchaseQty').value=1;$('purchaseCost').value='';
    renderPurchaseLines();purchaseMessage('');
  }catch(e){purchaseMessage(e.message);alert(e.message);}
};
async function loadPurchases() {
  if (!cloudClient||!session||!navigator.onLine) { $('purchaseHistory').textContent='Connect to load purchase requests.'; return; }
  try {
    const scope=receiptScope();const client=cloudClient;
    const {data,error}=await client.from('cv_mobile_purchases').select('mobile_purchase_id,payload,status,desktop_record_number,created_at,receipt_status').order('created_at',{ascending:false}).limit(50);
    if(error)throw error;
    if(client!==cloudClient||!sameReceiptScope(scope))return;
    $('purchaseHistory').innerHTML=(data||[]).map(p=>`<article class="order-card"><h3>${esc(p.payload.vendor||'Purchase')}</h3><div class="muted small">${esc(p.mobile_purchase_id)} · ${esc(p.payload.purchase_date)}</div><div class="meta"><span class="chip">${esc(p.status)}</span><span class="chip">${esc(({none:'No receipt',waiting:'Receipt awaiting PC archive',archived:'Receipt saved on PC · cloud retained',cleared:'Receipt saved on PC · cloud cleared'})[p.receipt_status]||'No receipt')}</span>${p.desktop_record_number?`<span class="chip">PC: ${esc(p.desktop_record_number)}</span>`:''}</div></article>`).join('')||'<div class="empty">No purchase requests yet.</div>';
  } catch(e){$('purchaseHistory').textContent='Unable to load purchases. Verify desktop migration 008.';}
}
let purchaseSending=false;
async function sendPurchase() {
  if(purchaseSending||!purchasePending)return;
  if(!cloudClient||!session||!navigator.onLine)return alert('Connect and sign in to submit purchases.');
  // Prevent an uncertain request being retried to a different shop.
  if(purchasePending.shop_id!==shop?.id || (purchasePending.scope&&!sameReceiptScope(purchasePending.scope)))return alert('Sign in to the original CV shop/account to retry this request.');
  purchaseSending=true;$('retryPurchase').disabled=true;purchaseMessage('Submitting…',true);
  try {
    const pending=purchasePending;
    const client=cloudClient;
    const params={p_purchase:pending.payload};
    let expectedHash=null;
    if(pending.receipt){
      const pdf=pending.receipt.mime==='application/pdf';
      params[pdf?'p_pdf':'p_jpeg']=pdf?pending.receipt.pdf:pending.receipt.jpeg;
      expectedHash=await receiptHash(pdf?pending.receipt.pdf:pending.receipt.jpeg);
      if(!sameReceiptScope(pending.scope)||client!==cloudClient)throw new Error('Sign-in changed. Retry with the original account.');
    }
    const {data,error}=await client.rpc(pending.receipt?(pending.receipt.mime==='application/pdf'?'cv_submit_purchase_with_pdf':'cv_submit_purchase_with_receipt'):'cv_submit_mobile_purchase',params);
    if(pending.receipt&&!error&&(!data?.id||data?.receipt_sha256!==expectedHash))throw new Error('Receipt upload was not confirmed. Retry the same request.');
    if(error)throw error;
    localStorage.removeItem(purchasePendingKey);purchasePending=null;purchaseLines=[];receiptDraft=null;
    ['purchaseVendor','purchaseInvoice','purchaseNotes'].forEach(id=>$(id).value='');
    ['purchaseTax','purchaseShipping','purchaseDiscount'].forEach(id=>$(id).value='0');
    renderPurchase();purchaseMessage('Purchase submitted. Awaiting PC approval.');await loadPurchases();alert('Purchase submitted. Approve it on the PC to record the purchase and receive any tracked stock.');
  }catch(e){const msg='Submission not confirmed. Your request is saved for retry. '+String(e?.message||'Unable to contact server.');purchaseMessage(msg,true);alert(msg);}
  finally{purchaseSending=false;$('retryPurchase').disabled=false;}
}
$('submitPurchase').onclick=()=>{
  try {
    if(!cloudClient||!session||!navigator.onLine||!shop)return alert('Connect and sign in first.');
    if(receiptProcessing||purchasePending)return;
    if(receiptDraft&&!sameReceiptScope(receiptDraft.scope))throw new Error('Remove the old receipt or sign in to its original account.');
    const vendor=$('purchaseVendor').value.trim();
    if(!vendor||!$('purchaseDate').value)throw new Error('Enter a vendor and purchase date.');
    if($('purchaseSku').value.trim()||$('purchaseDescription').value.trim()||$('purchaseCost').value.trim()||$('purchasePicker').value)throw new Error('Tap Add Purchase Line to save the item you entered before submitting.');
    if(!purchaseLines.length)throw new Error('Add at least one purchase line before submitting.');
    const tax=numericInput('purchaseTax'),shipping=numericInput('purchaseShipping'),discount=numericInput('purchaseDiscount');
    if(discount>purchaseLines.reduce((s,l)=>s+l.quantity*l.unit_cost,0)+tax+shipping)throw new Error('Discount exceeds purchase total.');
    const payload={mobile_purchase_id:'PUR-'+uid(),vendor,purchase_date:$('purchaseDate').value,invoice_number:$('purchaseInvoice').value.trim(),items:purchaseLines,tax,shipping,discount,notes:$('purchaseNotes').value.trim()};
    const queued={shop_id:shop.id,payload,scope:receiptScope(),receipt:receiptDraft?(receiptDraft.mime==='application/pdf'?{pdf:receiptDraft.pdf,mime:receiptDraft.mime,size:receiptDraft.size}:{jpeg:receiptDraft.jpeg,size:receiptDraft.size}):null};
    try{save(purchasePendingKey,queued);}catch(_e){throw new Error('Unable to save the retry copy on this phone. Free browser storage or choose a smaller photo; nothing was submitted.');}
    purchasePending=queued;renderPurchase();sendPurchase();
  }catch(e){purchaseMessage(e.message);alert(e.message);}
};
$('retryPurchase').onclick=sendPurchase;
$('refreshPurchases').onclick=loadPurchases;

// Customer queue is scoped to the last authenticated user, CV shop and project.
const customerKeys={scope:'cv_customer_scope_v030',queue:'cv_customer_queue_v030',remote:'cv_customer_requests_v030'};
const customerFields=['name','phone','email','address','city','state','postal_code'];
let customerScope=load(customerKeys.scope,null);
let customerQueue=load(customerKeys.queue,[]);
let customerRemote=load(customerKeys.remote,[]);
let syncingCustomers=false, customerEdit=null, customerForOrder=false;
function scopeKey(s){return s?JSON.stringify([s.project,s.shop,s.user]):'';}
function activeScope(){return customerScope?.project===config.url&&(!session?.user?.id||customerScope.user===session.user.id)&&(!shop?.id||customerScope.shop===shop.id)?scopeKey(customerScope):'';}
function setCustomerScope(){
  if(!session?.user?.id||!shop?.id)return;
  const next={project:config.url,shop:shop.id,user:session.user.id};
  if(scopeKey(next)!==scopeKey(customerScope)){customerRemote=[];customers=[];save(customerKeys.remote,customerRemote);save(STORAGE.customers,customers);}
  customerScope=next;save(customerKeys.scope,next);
}
function clearCustomerScope(){if($('receiptOCRDialog').open)$('receiptOCRDialog').close();customerScope=null;customerRemote=[];customers=[];localStorage.removeItem(customerKeys.scope);localStorage.removeItem(customerKeys.remote);localStorage.removeItem(STORAGE.customers);}
function customerProfile(c={}){return Object.fromEntries(customerFields.map(k=>[k,String(c[k]||'').trim()]));}
function customerPhoneKey(v){let s=String(v||'').replace(/[^0-9]/g,'');return s.length===11&&s[0]==='1'?s.slice(1):s;}
function customerRequestRows(){
  const scope=activeScope();if(!scope)return [];
  const remote=customerRemote.filter(x=>x.scope===scope).map(x=>x.row);
  const ids=new Set(remote.map(r=>r.id));
  return [...remote,...customerQueue.filter(q=>q.scope===scope&&!ids.has(q.request.id)).map(q=>({
    id:q.request.id,action:q.request.action,target_customer_id:q.request.target_customer_id,
    payload:{profile:q.request.profile,base:q.request.base},status:q.state==='sent'?'submitted':'local',
    reason:q.error||'',created_at:q.created_at
  }))];
}
// Deleted/dismissed requests are terminal audit records, not customers.
function activeCustomerRequest(r){
  return ['local','submitted','importing','synced','conflict'].includes(r.status);
}
function customerRequestNeedsAttention(r){
  return activeCustomerRequest(r)&&(r.status!=='synced'||!customers.some(c=>String(c.desktop_customer_id)===String(r.desktop_customer_id)));
}
function customerChoices(){
  const pc=customers.map(c=>({...c,key:'pc:'+c.desktop_customer_id}));
  const waiting=customerRequestRows().filter(r=>r.action!=='update'&&['local','submitted','importing'].includes(r.status)).map(r=>({...r.payload.profile,
      key:'req:'+r.id,mobile_customer_id:r.id,desktop_customer_id:null,pending:true}));
  return [...pc,...waiting];
}
function selectOrderCustomer(c){
  current.customer=c?{source_customer_id:c.desktop_customer_id||null,mobile_customer_id:c.mobile_customer_id||null,
    customer_scope:c.mobile_customer_id?activeScope():null,name:c.name||'',phone:c.phone||'',email:c.email||''}:
    {source_customer_id:null,mobile_customer_id:null,name:'',phone:'',email:''};
  fillOrderForm();
}
function renderCustomerPage(){
  const needle=$('customerSearch').value.trim().toLowerCase();
  const records=(activeScope()?customers:[]).filter(c=>[c.name,c.phone,c.email,c.address].join(' ').toLowerCase().includes(needle));
  $('customerList').innerHTML=records.map(c=>`<article class="order-card"><div class="row"><div class="grow"><h3>${esc(c.name)}</h3><div class="muted small">${esc([c.phone,c.email].filter(Boolean).join(' · ')||'No contact details')}</div></div><button class="btn secondary" data-customer-view="${esc(c.desktop_customer_id)}">View</button></div><div class="toolbar"><button class="btn" data-customer-use="${esc(c.desktop_customer_id)}">New Order</button><button class="btn secondary" data-customer-edit="${esc(c.desktop_customer_id)}">Edit</button></div></article>`).join('')||'<div class="empty">No matching customers.</div>';
  const pending=customerRequestRows().filter(customerRequestNeedsAttention);
  $('customerQueueList').innerHTML=pending.map(r=>{
    const state=r.status==='local'?'On this device':r.status==='synced'?'Waiting for customer list':r.status==='conflict'?'Review needed':'Waiting for PC';
    return `<article class="order-card"><h3>${esc(r.payload.profile.name)}</h3><div class="meta"><span class="chip ${r.status==='conflict'?'bad':'warn'}">${state}</span><span class="chip">${esc(r.action)}</span></div>${r.reason?`<p class="hint">${esc(r.reason)}</p>`:''}${r.status==='conflict'&&r.action!=='update'?`<label>Link to an existing customer<select data-link-target="${r.id}"><option value="">Select a matching customer</option>${customers.map(c=>`<option value="${esc(c.desktop_customer_id)}">${esc([c.name,c.phone,c.email].filter(Boolean).join(' · '))}</option>`).join('')}</select></label><button class="btn secondary" data-customer-link="${r.id}">Link existing</button>`:''}${r.status==='conflict'&&r.action==='update'?`<button class="btn secondary" data-edit-dismiss="${r.id}">Dismiss conflicting edit</button>`:''}${['local','submitted','importing'].includes(r.status)&&r.action!=='update'?`<div class="toolbar"><button class="btn" data-request-use="${r.id}">New Order</button></div>`:''}</article>`;
  }).join('')||'<div class="empty">No customers waiting to sync.</div>';
  $('customerQueueCount').textContent=String(pending.length);
  const find=id=>customers.find(c=>String(c.desktop_customer_id)===id);
  document.querySelectorAll('[data-customer-view]').forEach(b=>b.onclick=()=>viewCustomer(find(b.dataset.customerView)));
  document.querySelectorAll('[data-customer-use]').forEach(b=>b.onclick=()=>useCustomer(find(b.dataset.customerUse)));
  document.querySelectorAll('[data-customer-edit]').forEach(b=>b.onclick=()=>openCustomerForm(find(b.dataset.customerEdit),false));
  document.querySelectorAll('[data-request-use]').forEach(b=>b.onclick=()=>useCustomer(customerChoices().find(c=>c.mobile_customer_id===b.dataset.requestUse)));
  document.querySelectorAll('[data-edit-dismiss]').forEach(b=>b.onclick=async()=>{if(!confirm('Dismiss this failed edit? The PC customer is unchanged.'))return;try{const {error}=await cloudClient.rpc('cv_dismiss_customer_edit',{p_id:b.dataset.editDismiss});if(error)throw error;await reloadCloudData();}catch(e){alert(e.message||e);}});
  document.querySelectorAll('[data-customer-link]').forEach(b=>b.onclick=async()=>{
    const picker=document.querySelector('[data-link-target="'+b.dataset.customerLink+'"]');
    const target=find(picker.value);if(!target)return alert('Choose the correct existing customer first.');
    if(!confirm('Link this request and any waiting orders to '+target.name+'? Existing contact details will not be overwritten.'))return;
    if(!session||!shop||!navigator.onLine)return alert('Connect and sign in to resolve this request.');
    try{const {error}=await cloudClient.rpc('cv_link_mobile_customer',{p_id:b.dataset.customerLink,p_target:Number(target.desktop_customer_id)});if(error)throw error;await reloadCloudData();}catch(e){alert(e.message||e);}
  });
}
function useCustomer(c){
  if(!c)return;
  if(current.items.length&&!confirm('Use '+c.name+' for the current order? Existing items will be kept.'))return;
  selectOrderCustomer(c);switchPage('orderPage');
}
function viewCustomer(c){
  if(!c)return;
  $('customerDetailName').textContent=c.name;
  $('customerDetailContact').textContent=[c.phone,c.email,c.address,[c.city,c.state,c.postal_code].filter(Boolean).join(' ')].filter(Boolean).join('\n')||'No contact information';
  $('customerBalance').textContent=c.outstanding_balance==null?'Unavailable':money(c.outstanding_balance);
  $('customerHistoryList').innerHTML=(c.mobile_history||[]).map(o=>`<div class="line"><div><strong>${esc(o.number)}</strong><div class="muted small">${esc(o.date)} · ${esc(o.status)}</div><div class="muted small">Paid ${money(o.paid)} · Due ${money(o.balance)}</div></div><strong>${money(o.total)}</strong></div>`).join('')||(c.outstanding_balance==null?'<div class="empty">Order history requires owner/admin access and a current PC sync.</div>':'<div class="empty">No synced desktop order history.</div>');
  $('detailNewOrder').onclick=()=>{$('customerDetail').close();useCustomer(c);};
  $('detailEdit').onclick=()=>{$('customerDetail').close();openCustomerForm(c,false);};
  $('customerDetail').showModal();
}
function openCustomerForm(c=null,forOrder=false){
  if(forOrder&&(current.customer?.source_customer_id||current.customer?.mobile_customer_id)){if(!confirm('Create and use a different customer for this order?'))return;}
  if(!activeScope())return alert('Sign in and sync with your CV shop once before adding or editing customers.');
  if(c&&customerRequestRows().some(r=>r.action==='update'&&String(r.target_customer_id)===String(c.desktop_customer_id)&&['local','submitted','importing'].includes(r.status)))return alert('An edit is already waiting for the PC. Please sync first.');
  customerEdit=c?{id:c.desktop_customer_id,base:customerProfile(c)}:null;customerForOrder=forOrder;
  const p=c?customerProfile(c):forOrder&&!current.customer?.source_customer_id&&!current.customer?.mobile_customer_id?{...customerProfile(),name:current.customer.name,phone:current.customer.phone,email:current.customer.email}:customerProfile();
  for(const k of customerFields)$('cf_'+k).value=p[k]||'';
  $('cf_notes').value='';$('cf_notes_label').classList.toggle('hidden',!!c);
  $('customerFormTitle').textContent=c?'Edit Customer':'New Customer';
  $('customerFormError').textContent='';$('customerForm').showModal();
}
function persistCustomerQueue(next){save(customerKeys.queue,next);customerQueue=next;}
async function saveCustomerForm(){
  const scope=activeScope();
  if(!scope)return alert('Connect to your original CV shop.');
  let p=customerProfile(Object.fromEntries(customerFields.map(k=>[k,$('cf_'+k).value])));
  if(!p.name||['walk-in','walk in','walk-in / no customer'].includes(p.name.toLowerCase())){ $('customerFormError').textContent='Enter a customer name.';return; }
  if(p.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)){ $('customerFormError').textContent='Enter a valid email or leave it blank.';return; }
  if(p.name.length>200||Object.values(p).some(v=>v.length>500)){ $('customerFormError').textContent='Customer details are too long.';return; }
  const matches=customerChoices().filter(c=>String(c.desktop_customer_id)!==String(customerEdit?.id??'')&&
    ((p.email&&p.email.toLowerCase()===String(c.email||'').toLowerCase())||(customerPhoneKey(p.phone)&&customerPhoneKey(p.phone)===customerPhoneKey(c.phone))));
  if(matches.length){$('customerFormError').textContent='Matching phone or email: '+matches.map(c=>c.name).join(', ')+'. Select or edit the existing customer.';return;}
  if(!customerEdit&&customerChoices().some(c=>c.name.toLowerCase()===p.name.toLowerCase())&&!confirm('A customer has the same name. Create a separate customer?'))return;
  const request={id:crypto.randomUUID?crypto.randomUUID():Array.from(crypto.getRandomValues(new Uint8Array(16)),(x,i)=>(i===4||i===6||i===8||i===10?'-':'')+(i===6?(x&15)|64:i===8?(x&63)|128:x).toString(16).padStart(2,'0')).join(''),action:customerEdit?'update':'create',target_customer_id:customerEdit?.id||null,profile:{...p,notes:customerEdit?'':$('cf_notes').value.trim()},base:customerEdit?.base||null};
  if(request.profile.notes.length>2000){$('customerFormError').textContent='Notes are too long.';return;}
  try{persistCustomerQueue([...customerQueue,{scope,request,state:'local',created_at:new Date().toISOString()}]);}
  catch(e){$('customerFormError').textContent='Device storage is full; customer not saved.';return;}
  $('customerForm').close();
  if(customerForOrder&&!customerEdit){selectOrderCustomer({...p,mobile_customer_id:request.id});switchPage('orderPage');}
  else{renderCustomerPage();renderCustomers();}
  if(navigator.onLine&&session&&shop)await reloadCloudData();
}
async function syncCustomerRequests(){
  if(syncingCustomers||!navigator.onLine||!cloudClient||!session||!shop||!activeScope())return;
  const scope=activeScope();if(scope!==scopeKey({project:config.url,shop:shop.id,user:session.user.id}))return;
  syncingCustomers=true;
  try{
    for(const q of customerQueue.filter(q=>q.scope===scope&&q.state==='local')){
      if(activeScope()!==scope||!session||!shop)break;
      try{
        const {error}=await cloudClient.rpc('cv_submit_mobile_customer',{p_request:q.request});
        if(error)throw error;
        persistCustomerQueue(customerQueue.map(x=>x.request.id===q.request.id?{...x,state:'sent',error:''}:x));
      }catch(e){
        try{persistCustomerQueue(customerQueue.map(x=>x.request.id===q.request.id?{...x,error:String(e.message||e)}:x));}catch{}
        if(isNetworkError(e))break;
      }
    }
  }finally{syncingCustomers=false;}
}
function acceptCustomerRequests(rows){
  const scope=activeScope();if(!scope)return;
  customerRemote=(rows||[]).map(row=>({scope,row}));save(customerKeys.remote,customerRemote);
  const ids=new Set(rows.map(r=>r.id));
  persistCustomerQueue(customerQueue.filter(q=>q.scope!==scope||!ids.has(q.request.id)));
}
function customerUnavailableReason(order){
  const c=order.customer||{};
  if(c.mobile_customer_id){
    // Never interpret a different account's cache as a deletion.
    if(c.customer_scope!==activeScope())return '';
    const r=customerRequestRows().find(x=>x.id===c.mobile_customer_id);
    if(r&&['deleted','dismissed'].includes(r.status))return 'Customer was removed on the PC. Select another customer before submitting this order.';
    return '';
  }
  if(c.source_customer_id&&activeScope()&&!customers.some(x=>String(x.desktop_customer_id)===String(c.source_customer_id)))
    return 'Customer is not in the current directory. Refresh or choose another customer before submitting.';
  return '';
}
function orderCustomerWaitReason(order){
  const unavailable=customerUnavailableReason(order);if(unavailable)return unavailable;
  if(!order.customer?.mobile_customer_id)return '';
  if(order.customer.customer_scope!==activeScope())return 'Sign in to the original CV shop for this customer.';
  const r=customerRequestRows().find(r=>r.id===order.customer.mobile_customer_id);
  if(r?.status==='local')return 'Customer is waiting to upload.';
  if(r?.status==='conflict')return 'Resolve the customer conflict in Customers.';
  return '';
}
$('customerSearch').oninput=renderCustomerPage;
$('newCustomerBtn').onclick=()=>openCustomerForm();
$('addOrderCustomerBtn').onclick=()=>{captureOrder();openCustomerForm(null,true);};
$('saveCustomerBtn').onclick=saveCustomerForm;
$('cancelCustomerBtn').onclick=()=>$('customerForm').close();
$('closeCustomerDetail').onclick=()=>$('customerDetail').close();
$('syncCustomersBtn').onclick=reloadCloudData;

// Invoices are private owner/admin records. PDF bytes are never kept in localStorage.
function signedInvoiceScope(){return (session?.user?.id&&shop?.id)?JSON.stringify([config.url,shop.id,session.user.id]):'';}
function clearInvoiceState(){
 invoiceRows=[];invoiceScope='';invoiceProfileReady=false;invoiceFile=null;invoiceFileScope='';invoiceDialogId=null;
 if($('invoiceDialog').open)$('invoiceDialog').close();
 $('invoiceHistory').innerHTML='';
}
function orderSubmitRpc(order){return order.invoice_requested?'cv_submit_order_with_invoice':'cv_submit_mobile_order';}
function invoiceForOrder(id){return signedInvoiceScope()&&invoiceScope===signedInvoiceScope()?invoiceRows.find(i=>i.order_id===id):null;}
async function refreshInvoiceMetadata(){
 const scope=signedInvoiceScope();if(!scope)return;
 try{
  const [r,p]=await Promise.all([
   cloudClient.from('cv_mobile_invoices').select('id,order_id,source,status,invoice_number,revision,created_at,updated_at').eq('shop_id',shop.id).order('created_at',{ascending:false}).limit(500),
   cloudClient.from('cv_invoice_profile').select('shop_id').eq('shop_id',shop.id).limit(1)
  ]);
  if(scope!==signedInvoiceScope())return;
  if(r.error||p.error)throw r.error||p.error;
  invoiceScope=scope;invoiceRows=r.data||[];invoiceProfileReady=!!p.data?.length;
 }catch(e){console.warn('Invoice metadata not available',e.message);if(scope===signedInvoiceScope()){invoiceRows=[];invoiceScope='';invoiceProfileReady=false;}}
}
function invoiceOrderControls(o){
 if(!signedInvoiceScope())return '';
 const i=invoiceForOrder(o.id);
 if(i){
  const title=i.status==='preparing'?'Finish PDF':i.status==='requested'?'Check invoice':'View / Share Invoice';
  const chip=i.status==='archived'?'Saved to PC':i.status==='ready'?'PDF ready · awaiting PC archive':i.status==='preparing'?'PDF not finished':'Waiting for PC';
  return `<div class="invoice-controls"><div class="grow"><span class="chip ${['ready','archived'].includes(i.status)?'good':'warn'}">${esc(chip)}</span>${i.invoice_number?`<div class="muted small">${esc(i.invoice_number)}</div>`:''}</div><button class="btn secondary" data-invoice-open="${esc(i.id)}">${title}</button></div>`;
 }
 if(!['submitted','importing','synced_to_desktop'].includes(o.sync_status))return '';
 return `<div class="invoice-controls"><button class="btn secondary" data-order-invoice="${esc(o.id)}">${o.sync_status==='submitted'?'Create Invoice':'Request PC Invoice'}</button></div>`;
}
function renderInvoiceHistory(){
 const needle=$('invoiceSearch').value.trim().toLowerCase();
 const rows=(signedInvoiceScope()&&invoiceScope===signedInvoiceScope()?invoiceRows:[]).filter(r=>r.invoice_number&&String(r.invoice_number).toLowerCase().includes(needle));
 $('invoiceHistory').innerHTML=rows.map(r=>`<article class="order-card"><div class="row"><div class="grow"><strong>${esc(r.invoice_number)}</strong><div class="muted small">Revision ${esc(r.revision||1)} · ${esc(r.status==='archived'?'Saved to PC':r.status==='ready'?'PDF ready':'PDF not finished')}</div></div><button class="btn secondary" data-invoice-open="${esc(r.id)}">${r.status==='preparing'?'Finish PDF':'View / Share'}</button></div></article>`).join('')||'<div class="empty">No matching invoices. Refresh / Sync to check the cloud.</div>';
}
$('invoiceSearch').oninput=renderOrdersPage;
function invoiceAccess(){
 const scope=signedInvoiceScope();
 if(!scope||!cloudClient||!navigator.onLine)throw new Error('Connect and sign in as the shop owner/admin to access invoices.');
 return scope;
}
async function requestOrderInvoice(id){
 if(invoiceBusy)return;
 const existing=invoiceForOrder(id);if(existing)return openInvoice(existing.id);
 const o=cloudOrders.find(o=>o.id===id);if(!o)return;
 if(!confirm(o.sync_status==='submitted'?'Reserve the first invoice for this order? It will be saved to the PC invoice history.':'Request the latest saved PDF from the PC? The PC must be connected to respond.'))return;
 invoiceBusy=true;let next;
 try{
  const scope=invoiceAccess();
  const {data,error}=await cloudClient.rpc('cv_issue_mobile_invoice',{p_order_id:id});
  if(error)throw error;if(scope!==signedInvoiceScope())return;
  next=data?.id;if(!next)throw new Error('Invoice request not confirmed.');
  await refreshInvoiceMetadata();renderOrdersPage();
 }catch(e){alert(e.message||String(e));}
 finally{invoiceBusy=false;}
 if(next)await openInvoice(next);
}
function invoiceDialogState(title,status,hint,ready=false){
 $('invoiceDialogNumber').textContent=title;
 $('invoiceDialogStatus').textContent=status;
 $('invoiceDialogHint').textContent=hint;
 $('invoiceDownloadBtn').disabled=!ready;$('invoiceShareBtn').disabled=!ready;
}
async function openInvoice(id){
 if(invoiceBusy)return;invoiceBusy=true;
 invoiceFile=null;invoiceFileScope='';invoiceDialogId=id;
 try{
  const scope=invoiceAccess(),client=cloudClient,shopId=shop.id;
  if(!$('invoiceDialog').open)$('invoiceDialog').showModal();
  invoiceDialogState('Invoice','Loading…','Checking private cloud invoice.');
  async function fetchRow(){
   const {data,error}=await client.from('cv_mobile_invoices').select('*').eq('id',id).eq('shop_id',shopId).single();
   if(error)throw error;if(scope!==signedInvoiceScope()||invoiceDialogId!==id)throw new Error('Invoice session changed or dialog closed.');
   return data;
  }
  let row=await fetchRow();
  if(row.status==='preparing'){
   invoiceDialogState(row.invoice_number,'Creating PDF…','Saving a permanent copy; you can retry if the connection drops.');
   const pdf=CVInvoicePDF.makePdf(row.packet);
   if(pdf.length>2097152)throw new Error('PDF exceeds the 2 MB limit.');
   const {error}=await client.rpc('cv_finalize_mobile_invoice',{p_id:id,p_pdf:CVInvoicePDF.to64(pdf)});
   if(error)throw error;
   row=await fetchRow(); // Fetch the canonical winning bytes after a retry or concurrent generation.
  }
  if(row.status==='requested'){
   invoiceDialogState('Desktop invoice','Waiting for PC','Open CV Inventory on the PC and use Sync Now. It will send the latest saved PDF, or generate one if none exists.');
   return;
  }
  if(!['ready','archived'].includes(row.status)||!row.pdf_base64||!row.pdf_sha256)throw new Error('Invoice is not ready.');
  const bytes=CVInvoicePDF.from64(row.pdf_base64);
  if(bytes.length>2097152||String.fromCharCode(...bytes.slice(0,5))!=='%PDF-')throw new Error('Invalid PDF.');
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(x=>x.toString(16).padStart(2,'0')).join('');
  if(digest!==row.pdf_sha256)throw new Error('PDF verification failed.');
  if(scope!==signedInvoiceScope()||invoiceDialogId!==id)return;
  const name=String(row.invoice_number||'Invoice').replace(/[^A-Za-z0-9_-]/g,'_')+'_R'+Number(row.revision||1)+'.pdf';
  invoiceFile=new File([bytes],name,{type:'application/pdf'});invoiceFileScope=scope;
  invoiceDialogState(row.invoice_number,row.status==='archived'?'Saved in PC invoice history':'PDF ready · will archive on PC',
    'Share through Messages, Mail or other apps on this device. No invoice is sent automatically.',true);
  await refreshInvoiceMetadata();renderOrdersPage();
 }catch(e){
  if($('invoiceDialog').open&&invoiceDialogId===id)invoiceDialogState('Invoice','Could not open PDF',e.message||String(e));
  else if(invoiceDialogId===id)alert(e.message||String(e));
 }finally{invoiceBusy=false;}
}
function validInvoiceFile(){return invoiceFile&&invoiceFileScope===signedInvoiceScope()&&!!signedInvoiceScope();}
function downloadInvoice(){
 if(!validInvoiceFile())return alert('Open the invoice while signed in first.');
 const url=URL.createObjectURL(invoiceFile),a=document.createElement('a');a.href=url;a.download=invoiceFile.name;a.target='_blank';a.rel='noopener';
 document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
}
function shareInvoice(){
 if(!validInvoiceFile())return alert('Open the invoice while signed in first.');
 const file=invoiceFile;
 if(navigator.share&&navigator.canShare&&navigator.canShare({files:[file]})){
  navigator.share({files:[file],title:file.name}).catch(e=>{if(e.name!=='AbortError')alert('Sharing failed. Use Open / Save PDF and share from Files.');});
 }else{downloadInvoice();alert('Use the saved PDF in Files or Downloads to share it through Messages.');}
}
$('closeInvoiceBtn').onclick=()=>{$('invoiceDialog').close();invoiceDialogId=null;invoiceFile=null;invoiceFileScope='';};
$('invoiceDialog').addEventListener('close',()=>{invoiceDialogId=null;invoiceFile=null;invoiceFileScope='';});
$('invoiceRefreshBtn').onclick=()=>{if(invoiceDialogId)openInvoice(invoiceDialogId);};
$('invoiceDownloadBtn').onclick=downloadInvoice;
$('invoiceShareBtn').onclick=shareInvoice;

// Supplies use only the signed-in shop's confirmed PC snapshot. No speculative deductions.
const supplyQueueKey='cv_supply_actions_unconfirmed_v060';
let supplyQueue=load(supplyQueueKey,[]),supplyRows=[],supplyActions=[],supplyScope=null,supplyReady=false,supplyBusy=false,supplySending=false;
function visibleSupplies(){return sameReceiptScope(supplyScope)?supplyRows:[];}
function supplyNum(n){return String(Number(n||0)/1000);}
function scopedSupplyQueue(){return supplyQueue.filter(q=>sameReceiptScope(q.scope));}
function supplyPending(id){return scopedSupplyQueue().some(q=>q.params.p_supply_id===id)||(sameReceiptScope(supplyScope)&&supplyActions.some(a=>a.supply_id===id&&a.status==='pending'));}
function renderSupplies(){
  if(!$('supplyList'))return;
  const signed=!!receiptScope(),items=visibleSupplies(),ready=signed&&sameReceiptScope(supplyScope)&&supplyReady;
  const low=items.filter(r=>r.reserve_milli<=r.threshold_milli);
  $('supplyCount').textContent=ready?items.length:'—';$('supplyLow').textContent=ready?low.length:'—';
  $('supplyPendingCount').textContent=ready?items.filter(r=>supplyPending(r.id)).length:'—';
  if(!signed){$('supplyMessage').textContent='Sign in to see supplies.';$('supplyList').innerHTML='';return;}
  if(!ready){$('supplyMessage').textContent='Refresh supplies online. Check migration 009 if the list does not load.';$('supplyList').innerHTML='';return;}
  $('supplyMessage').textContent=navigator.onLine?'Confirmed on PC · changes may wait for desktop sync.':'Offline — showing last confirmed counts. Connect before recording usage.';
  const search=$('supplySearch').value.toLowerCase(),filter=$('supplyFilter').value;
  const filtered=items.filter(r=>(filter!=='low'||r.reserve_milli<=r.threshold_milli)&&[r.sku,r.name,r.category,r.unit].join(' ').toLowerCase().includes(search));
  $('supplyList').innerHTML=filtered.map(r=>{
    const pending=supplyPending(r.id),queued=scopedSupplyQueue().some(q=>q.params.p_supply_id===r.id);
    const last=supplyActions.find(a=>a.supply_id===r.id);
    const disabled=pending||!navigator.onLine||supplySending;
    const btn=(kind,label,allowed)=>`<button class="btn secondary" data-supply-id="${esc(r.id)}" data-supply-kind="${kind}" ${!allowed||disabled?'disabled':''}>${label}</button>`;
    return `<article class="inventory-item supply-card"><h3>${esc(r.name)}</h3><div class="muted small">${esc(r.sku)} · ${esc(r.category)} · ${esc(r.unit)}</div><div class="meta"><span class="chip">${r.mode==='container'?'Reserve':'On hand'}: ${supplyNum(r.reserve_milli)}</span>${r.mode==='container'?`<span class="chip">In use: ${supplyNum(r.active_milli)}</span>`:''}<span class="chip ${r.reserve_milli<=r.threshold_milli?'warn':'good'}">${r.reserve_milli===0?'Out of reserve':r.reserve_milli<=r.threshold_milli?'Low stock':'Stock OK'} · Low at ${supplyNum(r.threshold_milli)}</span></div><div class="toolbar">${r.mode==='container'?btn('open','Open Container',r.reserve_milli>=1000)+btn('empty','Mark Empty',r.active_milli>=1000):btn('use','Record Usage',r.reserve_milli>0)}${queued?`<button class="btn" data-supply-retry="${esc(r.id)}">Retry</button>`:''}</div>${pending?'<p class="hint">Awaiting confirmation from PC. Counts have not changed locally.</p>':last?.status==='rejected'?`<p class="hint">Last request rejected: ${esc(last.message)}</p>`:''}<details><summary>Recent usage history</summary>${(r.history||[]).map(h=>`<div class="history-line">${esc(h.created_at)} · ${esc(h.source)} · ${esc(h.kind)}<br>Reserve ${supplyNum(h.reserve_delta)}, in use ${supplyNum(h.active_delta)} · ${esc(h.reason)}</div>`).join('')||'No history yet.'}</details></article>`;
  }).join('')||'<div class="empty">No matching supplies. Add supplies on the PC and sync.</div>';
  document.querySelectorAll('[data-supply-kind]').forEach(b=>b.onclick=()=>requestSupply(b.dataset.supplyId,b.dataset.supplyKind));
  document.querySelectorAll('[data-supply-retry]').forEach(b=>b.onclick=()=>retrySupply(b.dataset.supplyRetry));
}
async function loadSupplies(){
  if(supplyBusy||!cloudClient||!session||!shop||!navigator.onLine){renderSupplies();return;}
  const scope=receiptScope(),client=cloudClient;supplyBusy=true;
  try{
    const [items,actions,pending]=await Promise.all([
      client.from('cv_supply_items').select('*').eq('shop_id',shop.id).order('name'),
      client.from('cv_supply_actions').select('*').eq('shop_id',shop.id).order('created_at',{ascending:false}).limit(1000),
      client.from('cv_supply_actions').select('*').eq('shop_id',shop.id).eq('status','pending')
    ]);
    if(!sameReceiptScope(scope)||client!==cloudClient)return;
    if(items.error||actions.error||pending.error)throw items.error||actions.error||pending.error;
    supplyScope=scope;supplyRows=items.data||[];supplyActions=[...new Map([...(actions.data||[]),...(pending.data||[])].map(a=>[a.id,a])).values()];supplyReady=true;
    // A server record proves the same locally saved request arrived.
    const ids=new Set(supplyActions.map(a=>a.id));
    const remaining=supplyQueue.filter(q=>!sameReceiptScope(q.scope)||!ids.has(q.params.p_id));
    if(remaining.length!==supplyQueue.length){save(supplyQueueKey,remaining);supplyQueue=remaining;}
  }catch(e){if(sameReceiptScope(scope)){supplyReady=false;console.warn('Supply sync unavailable',e?.message);}}
  finally{supplyBusy=false;renderSupplies();renderDashboard();if(currentPage==='purchasePage')renderPurchase();}
}
async function requestSupply(id,kind){
  if(!supplyReady||!navigator.onLine||!receiptScope()||supplyPending(id)||supplySending)return;
  const r=visibleSupplies().find(x=>x.id===id);if(!r)return;
  let amount=1000;
  if(kind==='use'){
    const input=prompt('Quantity used ('+r.unit+')?');if(input===null)return;
    if(!/^\d+(?:\.\d{1,3})?$/.test(input.trim()))return alert('Enter a positive amount with up to three decimals.');
    amount=Math.round(Number(input)*1000);
    if(!Number.isSafeInteger(amount)||amount<=0||amount>r.reserve_milli)return alert('Enter a quantity no larger than stock on hand.');
  }else if(!confirm((kind==='open'?'Open one container of ':'Mark one open container empty for ')+r.name+'?'))return;
  if(supplyPending(id)||supplySending)return;
  const q={scope:receiptScope(),params:{p_id:'SUP-'+uid(),p_supply_id:id,p_kind:kind,p_amount_milli:amount,p_expected_revision:r.revision}};
  try{save(supplyQueueKey,[...supplyQueue,q]);supplyQueue.push(q);}catch(e){return alert('Could not save the retry copy. Nothing was submitted.');}
  await sendSupply(q);
}
async function retrySupply(id){const q=scopedSupplyQueue().find(x=>x.params.p_supply_id===id);if(q)await sendSupply(q);}
async function sendSupply(q){
  if(supplySending||!navigator.onLine||!sameReceiptScope(q.scope)||!cloudClient)return;
  supplySending=true;renderSupplies();
  try{
    const {data,error}=await cloudClient.rpc('cv_submit_supply_action',q.params);
    if(error){
      // A definitive SQL rejection is safe to remove. Network uncertainty retains the same ID.
      if(!isNetworkError(error)&&error.code&&/^(P0001|23514|23505|22)/.test(error.code)){
        const remaining=supplyQueue.filter(x=>x.params.p_id!==q.params.p_id);save(supplyQueueKey,remaining);supplyQueue=remaining;
      }
      throw error;
    }
    if(!data||data.id!==q.params.p_id)throw new Error('Confirmation missing.');
    // A confirmed action ID is retained in the local queue until its state is read back.
    alert('Request received. The PC will record it on the next sync.');
  }catch(e){alert('Supply request: '+(e?.message||'Not confirmed')+'. Refresh or retry the saved request if present.');}
  finally{supplySending=false;await loadSupplies();renderSupplies();}
}
$('supplySearch').oninput=renderSupplies;$('supplyFilter').onchange=renderSupplies;$('refreshSupplies').onclick=loadSupplies;
window.addEventListener('offline',renderSupplies);
window.addEventListener('offline',renderDashboard);
window.addEventListener('focus',()=>{if(currentPage==='dashboardPage')loadDashboard();});
window.addEventListener('focus',()=>{if(currentPage==='supplyPage')loadSupplies();});
function renderDashboard(){
  const signed=!!receiptScope(),fresh=signed&&navigator.onLine&&dashState&&sameReceiptScope(dashState.scope);
  const put=(id,value)=>{if($(id))$(id).textContent=value;};
  put('dashOffline',pendingOrders.length);
  put('dashPending',fresh?dashState.pending:'—');put('dashReady',fresh?dashState.ready:'—');
  put('dashPurchases',fresh?dashState.purchases:'—');put('dashInventory',fresh?dashState.inventory:'—');
  put('dashSupply',fresh?dashState.supply:'—');
  put('dashboardStatus',!signed?'Sign in to load shop reminders.':!navigator.onLine?'Offline — live counts unavailable.':fresh?'Updated '+new Date(dashState.at).toLocaleTimeString():'Refresh to load shop reminders.');
}
async function loadDashboard(){
  if(dashBusy||!cloudClient||!receiptScope()||!navigator.onLine){renderDashboard();return;}
  const scope=receiptScope(),client=cloudClient;dashBusy=true;
  try{
    const count=(table,filter)=>filter(client.from(table).select('id',{count:'exact',head:true}).eq('shop_id',scope.shop));
    const [a,b,c,blanks,supplies]=await Promise.all([
      count('cv_mobile_orders',q=>q.in('sync_status',['submitted','importing'])),
      count('cv_mobile_orders',q=>q.eq('sync_status','synced_to_desktop').eq('desktop_status','Ready')),
      count('cv_mobile_purchases',q=>q.eq('status','submitted')),
      client.from('cv_inventory_items').select('on_hand,reserved,minimum_quantity').eq('shop_id',scope.shop).eq('is_active',true).limit(1000),
      client.from('cv_supply_items').select('reserve_milli,threshold_milli').eq('shop_id',scope.shop).limit(1000)
    ]);
    if(client!==cloudClient||!sameReceiptScope(scope))return;
    if([a,b,c,blanks,supplies].some(x=>x.error))throw new Error('Dashboard query failed.');
    dashState={scope,at:Date.now(),pending:a.count??'—',ready:b.count??'—',purchases:c.count??'—',
       inventory:!Array.isArray(blanks.data)||blanks.data.length>=1000?'—':blanks.data.filter(r=>Math.max(Number(r.on_hand||0)-Number(r.reserved||0),0)<=Number(r.minimum_quantity||0)).length,
       supply:!Array.isArray(supplies.data)||supplies.data.length>=1000?'—':supplies.data.filter(r=>Number(r.reserve_milli)<=Number(r.threshold_milli)).length};
  }catch(e){if(sameReceiptScope(scope))dashState=null;}
  finally{dashBusy=false;renderDashboard();}
}
$('refreshDashboard').onclick=async()=>{await reloadCloudData();renderDashboard();};
document.querySelectorAll('[data-target]').forEach(b=>b.onclick=()=>switchPage(b.dataset.target));
(async function boot(){ renderDashboard(); renderSettings(); renderInventory(); renderOrder(); renderOrdersPage(); updateStatus(); await configureClient(); })();

// Receipt OCR: scoped to this exact authenticated attachment. No writes or uploads
// until the existing explicit Submit for PC Approval path is used.
let ocrState=null,ocrRun=0;
function ocrCurrent(s){return s&&ocrState===s&&receiptDraft===s.receipt&&sameReceiptScope(s.scope)&&!purchasePending&&$('receiptOCRDialog').open;}
function ocrRegion(img){
  const z=Number($('ocrZoom').value)||1,half=.5/z,clamp=n=>Math.max(half,Math.min(1-half,n));
  const x=clamp(Number($('ocrPanX').value)/100),y=clamp(Number($('ocrPanY').value)/100);
  return [(x-half)*img.naturalWidth,(y-half)*img.naturalHeight,img.naturalWidth/z,img.naturalHeight/z];
}
function ocrCanvas(img,crop,canvas=document.createElement('canvas'),limit=3600){
  const r=crop?ocrRegion(img):[0,0,img.naturalWidth,img.naturalHeight],ratio=Math.min(1,limit/Math.max(r[2],r[3]));
  canvas.width=Math.max(1,Math.round(r[2]*ratio));canvas.height=Math.max(1,Math.round(r[3]*ratio));
  const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,...r,0,0,canvas.width,canvas.height);return canvas;
}
function enhancedOCRCanvas(img,crop){
  const canvas=ocrCanvas(img,crop,document.createElement('canvas'),3600);
  // Trim only light blank borders, never dark or photographed backgrounds.
  let ctx=canvas.getContext('2d',{willReadFrequently:true}),w=canvas.width,h=canvas.height;
  let data=ctx.getImageData(0,0,w,h),a=data.data;
  const lum=(i)=>Math.round(.299*a[i]+.587*a[i+1]+.114*a[i+2]);
  if(!crop&&[0,(w-1)*4,(h-1)*w*4,(w*h-1)*4].every(i=>lum(i)>=220)){
    let x0=w,y0=h,x1=0,y1=0;
    for(let y=0;y<h;y+=2)for(let x=0;x<w;x+=2)if(lum((y*w+x)*4)<200){x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);}
    if(x1>x0&&y1>y0){
      const px=Math.max(12,Math.ceil(w*.035)),py=Math.max(12,Math.ceil(h*.035));
      x0=Math.max(0,x0-px);y0=Math.max(0,y0-py);x1=Math.min(w,x1+px);y1=Math.min(h,y1+py);
      if(x1-x0>=20&&y1-y0>=20){data=ctx.getImageData(x0,y0,x1-x0,y1-y0);canvas.width=w=x1-x0;canvas.height=h=y1-y0;ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.putImageData(data,0,0);}
    }
  }
  const factor=Math.min(2.5,Math.max(1,1500/w),4200/Math.max(w,h));
  if(Math.abs(factor-1)>.05){const resized=document.createElement('canvas');resized.width=Math.max(1,Math.round(w*factor));resized.height=Math.max(1,Math.round(h*factor));resized.getContext('2d').drawImage(canvas,0,0,resized.width,resized.height);canvas.width=resized.width;canvas.height=resized.height;ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(resized,0,0);}
  data=ctx.getImageData(0,0,canvas.width,canvas.height);a=data.data;
  const histogram=new Uint32Array(256);
  for(let i=0;i<a.length;i+=4)histogram[lum(i)]++;
  const cutoff=a.length/4*.005;let lo=0,hi=255,sum=0;
  while(lo<255&&(sum+=histogram[lo])<cutoff)lo++;
  sum=0;while(hi>lo&&(sum+=histogram[hi])<cutoff)hi--;
  for(let i=0;i<a.length;i+=4){const v=hi-lo>20?Math.max(0,Math.min(255,(lum(i)-lo)*255/(hi-lo))):lum(i);a[i]=a[i+1]=a[i+2]=v;}
  ctx.putImageData(data,0,0);return canvas;
}
function paintOCR(){if(ocrCurrent(ocrState)&&ocrState.img)ocrCanvas(ocrState.img,true,$('ocrPreview'),800);}
['ocrZoom','ocrPanX','ocrPanY'].forEach(id=>$(id).oninput=paintOCR);
$('scanReceipt').onclick=async()=>{
  if(!receiptDraft||!sameReceiptScope(receiptDraft.scope)||purchasePending||receiptProcessing)return;
  if(purchaseLines.length)return alert('Start with no added purchase lines to avoid importing a receipt twice. Current purchase lines are retained.');
  const s={receipt:receiptDraft,scope:receiptScope(),img:null,parsed:null,raw:'',busy:false,variants:[],hint:null};ocrState=s;
  $('ocrRaw').value='';$('ocrPass').replaceChildren(new Option('Manual text',''));resetOCRManual();$('ocrProgress').textContent='Loading preview…';$('ocrWarnings').textContent='';$('ocrCandidates').replaceChildren();
  $('ocrPages').classList.add('hidden');$('ocrForce').checked=false;$('ocrZoom').value=1;$('ocrPanX').value=50;$('ocrPanY').value=50;$('ocrCrop').checked=false;$('ocrFees').checked=false;$('ocrVerified').checked=false;
  $('runReceiptOCR').disabled=false;$('ocrApply').disabled=false;
  $('receiptOCRDialog').showModal();
  const img=new Image();
  try{
    if(s.receipt.mime==='application/pdf'){
      const doc=await CVReceiptPDF.open(s.receipt.pdf);if(!ocrCurrent(s)){await doc.destroy();return;}s.doc=doc;s.page=1;
      const img=await CVReceiptPDF.image(doc,1);if(!ocrCurrent(s))return;s.img=img;$('ocrPage').textContent='Page 1 / '+doc.numPages;$('ocrPages').classList.remove('hidden');
    }else{await new Promise((resolve,reject)=>{img.onload=resolve;img.onerror=reject;img.src='data:image/jpeg;base64,'+s.receipt.jpeg;});s.img=img;$('ocrPages').classList.add('hidden');}
    if(!ocrCurrent(s))return;
    paintOCR();$('ocrProgress').textContent='Ready. First scan may take a minute to load the bundled English OCR model.';
  }catch{if(ocrCurrent(s))$('ocrProgress').textContent='Unable to preview image. You can paste corrected raw text.';}
};
$('closeReceiptOCR').onclick=()=>$('receiptOCRDialog').close();
$('receiptOCRDialog').addEventListener('close',()=>{
  ocrRun++;const s=ocrState;ocrState=null;
  if(s?.worker)Promise.resolve(s.worker.terminate()).catch(()=>{});
  if(s?.doc)Promise.resolve(s.doc.destroy()).catch(()=>{});
  $('ocrRaw').value='';$('ocrPass').replaceChildren(new Option('Manual text',''));resetOCRManual();$('ocrCandidates').replaceChildren();$('ocrWarnings').textContent='';$('ocrProgress').textContent='';
  const c=$('ocrPreview');c.width=1;c.height=1;
});
async function changeOCRPage(delta){
  const s=ocrState;if(!ocrCurrent(s)||s.busy||!s.doc)return;
  s.busy=true;try{const next=Math.max(1,Math.min(s.doc.numPages,s.page+delta));const img=await CVReceiptPDF.image(s.doc,next);if(ocrCurrent(s)){s.page=next;s.img=img;$('ocrPage').textContent='Page '+next+' / '+s.doc.numPages;paintOCR();}}catch(e){if(ocrCurrent(s))$('ocrProgress').textContent=e.message;}finally{if(ocrCurrent(s))s.busy=false;}
}
$('ocrPrev').onclick=()=>changeOCRPage(-1);$('ocrNext').onclick=()=>changeOCRPage(1);
$('runReceiptOCR').onclick=async()=>{
  const s=ocrState;if(!ocrCurrent(s)||s.busy||!s.img)return;
  s.busy=true;const run=++ocrRun;$('runReceiptOCR').disabled=true;$('ocrApply').disabled=true;$('ocrVerified').checked=false;
  const base=new URL('ocr/',location.href).href,previous=$('ocrRaw').value;
  const crop=$('ocrCrop').checked,force=$('ocrForce').checked;
  let worker,deadline;
  const still=()=>ocrCurrent(s)&&run===ocrRun;
  async function readImage(img,mode,cropped){
    if(!still())throw new Error('Scan closed.');
    if(!worker){
      if(!globalThis.Tesseract)throw new Error('OCR files not loaded. Refresh this app online.');
      worker=await Tesseract.createWorker('eng',1,{workerPath:base+'worker.min.js',corePath:base+'tesseract-core-lstm.wasm.js',langPath:base,workerBlobURL:false,cacheMethod:'none',logger:m=>{if(still())$('ocrProgress').textContent=m.status+' '+Math.round((m.progress||0)*100)+'%';},errorHandler:()=>{}});
      if(!still()){await worker.terminate();throw new Error('Scan closed.');}s.worker=worker;
    }
    const canvas=enhancedOCRCanvas(img,cropped);
    try{await worker.setParameters({tessedit_pageseg_mode:mode});const out=await worker.recognize(canvas);return {text:String(out.data.text||'').slice(0,60000),confidence:Number.isFinite(out.data.confidence)?Math.round(out.data.confidence):null};}
    finally{canvas.width=canvas.height=1;}
  }
  try{
    $('ocrProgress').textContent='Reading locally…';
    const operation=(async()=>{
      const variants=[];
      if(s.doc&&!crop&&!force){
        const chunks=[];let mixed=false;
        for(let n=1;n<=s.doc.numPages;n++){
          if(!still())return;
          $('ocrProgress').textContent='Reading PDF page '+n+' / '+s.doc.numPages;
          let raw=await CVReceiptPDF.text(s.doc,n);
          if(raw.replace(/\s/g,'').length<20){const img=await CVReceiptPDF.image(s.doc,n);raw=(await readImage(img,'6',false)).text;mixed=true;}
          chunks.push(raw);
        }
        variants.push({label:mixed?'PDF text + OCR':'PDF direct text',text:chunks.join('\n')});
      }else{
        for(const [mode,label] of [['6','Receipt block'],['11','Sparse / separated text']]){
          if(!still())return;
          const out=await readImage(s.img,mode,crop);
          variants.push({label:label+(out.confidence===null?'':' · OCR '+out.confidence+'%'),text:out.text});
        }
        if(previous.trim()&&(crop||force))variants.push({label:'Combine previous text + new region (review repeats)',text:previous+'\n'+variants[0].text});
      }
      if(!still())return;s.variants=variants;
      $('ocrPass').replaceChildren(...variants.map((v,i)=>new Option(v.label,String(i))));
      $('ocrPass').value='0';s.selectedPass=0;resetOCRManual();$('ocrRaw').value=variants[0].text;renderOCR();$('ocrProgress').textContent='OCR finished. Compare readings and verify every candidate; PDF direct text has no OCR confidence score.';
    })();
    await Promise.race([operation,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(new Error('Receipt scan timed out. Try one page or zoomed region.')),240000);})]);
  }catch(e){if(still()){ocrRun++;$('ocrProgress').textContent=String(e?.message||'Receipt scan unavailable.');}}
  finally{clearTimeout(deadline);if(worker)try{await worker.terminate();}catch{}if(ocrCurrent(s)){s.worker=null;s.busy=false;$('runReceiptOCR').disabled=false;$('ocrApply').disabled=false;}}
};
function renderOCR(){
  const s=ocrState;if(!ocrCurrent(s))return;
  s.raw=$('ocrRaw').value;s.parsed=CVReceiptOCR.parse(s.raw);
  $('ocrVerified').checked=false;$('ocrFees').checked=false;
  const parsed=s.parsed;
  $('ocrWarnings').textContent=[parsed.lines.length+' candidate(s) · parsed subtotal '+money(parsed.subtotal/100),...Object.entries(parsed.fees).filter(([,v])=>v!=null).map(([k,v])=>k+': '+money(v/100)),...parsed.warnings].join('\n');
  $('ocrCandidates').innerHTML=parsed.lines.map((l,i)=>'<div class="ocr-candidate"><label class="ocr-check"><input type="checkbox" data-ocr-check="'+i+'"><strong>'+esc(l.description)+'</strong></label><span>'+l.quantity+' × '+money(l.unit_cents/100)+' = '+money(l.total_cents/100)+(l.computed_total?' (calculated from printed qty/price)':'')+'</span><label>Type<select data-ocr-kind="'+i+'"><option value="inventory">Inventory</option><option value="supply">Supply</option><option value="expense">Expense</option><option value="equipment">Equipment</option></select></label><label>Printed or corrected SKU<input data-ocr-sku="'+i+'" value="'+esc(l.sku)+'"></label><label>Match existing stock<select data-ocr-choice="'+i+'"><option value="">Choose exact item</option></select></label><button type="button" class="btn secondary" data-ocr-remember="'+i+'">Remember verified match</button><p class="hint" data-ocr-match="'+i+'"></p></div>').join('');
  for(const [i,h] of parsed.hints.entries()){
    const card=document.createElement('div');card.className='ocr-candidate';
    card.innerHTML='<strong>Needs correction · '+esc(h.description)+'</strong><p class="hint">'+esc(h.raw)+(h.inferred_qty?' · Quantity calculated from subtotal; verify against original.':'')+'</p><button class="btn secondary" data-ocr-hint="'+i+'">Enter verified amounts</button>';
    $('ocrCandidates').append(card);
    card.querySelector('button').onclick=()=>{resetOCRManual();s.hint=h;$('ocrManualSku').value=h.sku;$('ocrManualDesc').value=h.description;$('ocrManualQty').value=h.suggested_qty||'';$('ocrManualCost').value=h.suggested_unit_cents!=null?(h.suggested_unit_cents/100).toFixed(2):'';$('ocrManualTotal').value=h.suggested_total_cents!=null?(h.suggested_total_cents/100).toFixed(2):'';$('ocrManual').open=true;$('ocrManual').scrollIntoView({block:'nearest'});};
  }
  parsed.lines.forEach((l,i)=>{
    const kind=document.querySelector('[data-ocr-kind="'+i+'"]'),sku=document.querySelector('[data-ocr-sku="'+i+'"]');
    const inv=ocrMatches('inventory',l.sku),sup=ocrMatches('supply',l.sku);
    if(inv.length===0&&sup.length===1)kind.value='supply';
    const choice=document.querySelector('[data-ocr-choice="'+i+'"]'),remember=document.querySelector('[data-ocr-remember="'+i+'"]');
    const vendor=$('purchaseVendor').value.trim(),key=JSON.stringify([receiptScope(),vendor.toLowerCase(),String(l.sku||l.description).trim().replace(/\s+/g,' ').toLowerCase(),l.sku?'sku':'description']);
    const data=()=>load('cv_receipt_matches_v083',{})||{};
    const saved=vendor?data()[key]:null;
    if(saved&&inv.length+sup.length===0){const r=(saved.kind==='inventory'?inventory:visibleSupplies()).find(r=>String(r.id)===String(saved.id));if(r){kind.value=saved.kind;sku.value=r.sku;}}
    const stock=()=>kind.value==='inventory'?inventory:kind.value==='supply'?visibleSupplies():[];
    const fill=()=>{choice.innerHTML='<option value="">Choose exact item</option>'+stock().map(r=>'<option value="'+esc(String(r.id))+'">'+esc([r.sku,r.name,r.color,r.size,r.unit].filter(Boolean).join(' — '))+'</option>').join('');const found=ocrMatches(kind.value,sku.value);choice.value=found.length===1?String(found[0].id):'';};
    choice.onchange=()=>{const r=stock().find(r=>String(r.id)===choice.value);if(r)sku.value=r.sku;update();};
    remember.onclick=()=>{if(!ocrCurrent(s)||!vendor||$('purchaseVendor').value.trim()!==vendor)return alert('Enter vendor before scanning again to remember matches.');const found=ocrMatches(kind.value,sku.value);if(found.length!==1)return alert('Choose one exact stock item first.');if(!confirm('Remember this verified supplier match for the current account? Check color and size.'))return;const m=data();m[key]={kind:kind.value,id:found[0].id};save('cv_receipt_matches_v083',m);alert('Verified match remembered on this device.');};
    const update=()=>{
      $('ocrVerified').checked=false;
      const tracked=['inventory','supply'].includes(kind.value);
      const matches=tracked?ocrMatches(kind.value,sku.value):[];
      document.querySelector('[data-ocr-match="'+i+'"]').textContent=!tracked?'No stock movement':matches.length===1?'Exact match: '+matches[0].name:matches.length>1?'Ambiguous SKU — correct before submitting':'Unmatched — PC must verify or create item.';
    };
    kind.onchange=()=>{fill();update();};sku.oninput=()=>{fill();update();};document.querySelector('[data-ocr-check="'+i+'"]').onchange=()=>$('ocrVerified').checked=false;fill();update();
  });
}
function resetOCRManual(){
  for(const id of ['ocrManualSku','ocrManualDesc','ocrManualQty','ocrManualCost','ocrManualTotal'])$(id).value='';
  $('ocrManual').open=false;if(ocrState)ocrState.hint=null;
}
$('ocrManualAdd').onclick=()=>{
  const s=ocrState;if(!ocrCurrent(s)||s.busy)return;
  const sku=$('ocrManualSku').value.trim(),desc=$('ocrManualDesc').value.trim().replace(/\s+/g,' '),qty=$('ocrManualQty').value.trim(),cost=$('ocrManualCost').value.trim(),total=$('ocrManualTotal').value.trim();
  const amount=/^[0-9]{1,7}\.[0-9]{2}$/;
  if(!desc||(sku&&!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(sku))||!/^[1-9][0-9]{0,4}$/.test(qty)||!amount.test(cost)||!amount.test(total)||Number(qty)*Math.round(Number(cost)*100)!==Math.round(Number(total)*100))return alert('Enter description, whole quantity and two-decimal costs. Quantity × unit price must equal printed total.');
  let raw=$('ocrRaw').value;
  if(s.hint)raw=raw.replace(s.hint.raw,'');
  $('ocrRaw').value=raw+'\n'+(sku?'SKU '+sku+' ':'')+desc+' '+qty+' x $'+cost+' = $'+total;
  resetOCRManual();renderOCR();
};
$('ocrPass').onchange=()=>{
  const s=ocrState;if(!ocrCurrent(s)||s.busy)return;
  const i=Number($('ocrPass').value),v=s.variants[i];if(!v)return;
  if(!confirm('Replace editable text and candidate selections with this OCR reading?')){$('ocrPass').value=String(s.selectedPass||0);return;}
  s.selectedPass=i;resetOCRManual();$('ocrRaw').value=v.text;renderOCR();
};
function ocrMatches(kind,sku){
  const key=String(sku||'').trim().toLowerCase();if(!key)return [];
  return (kind==='inventory'?inventory:kind==='supply'?visibleSupplies():[]).filter(r=>String(r.sku||'').trim().toLowerCase()===key);
}
$('ocrRaw').oninput=()=>{$('ocrVerified').checked=false;};
$('ocrFees').onchange=()=>{$('ocrVerified').checked=false;};
$('ocrReparse').onclick=renderOCR;
$('ocrSelectAll').onclick=()=>{document.querySelectorAll('[data-ocr-check]').forEach(x=>x.checked=true);$('ocrVerified').checked=false;};
$('ocrApply').onclick=()=>{
  const s=ocrState;
  if(!ocrCurrent(s)||s.busy)return;
  try{
    if(!$('ocrVerified').checked)throw new Error('Verify the selected candidates against the receipt first.');
    if(!s.parsed||s.raw!==$('ocrRaw').value)throw new Error('Re-parse the edited text first.');
    if(purchaseLines.length)throw new Error('Purchase lines already exist. Remove them before importing to prevent duplicates.');
    if($('purchaseSku').value.trim()||$('purchaseDescription').value.trim()||$('purchaseCost').value.trim()||$('purchasePicker').value)throw new Error('Clear or add the manually entered line before importing.');
    const lines=[];
    s.parsed.lines.forEach((l,i)=>{
      if(!document.querySelector('[data-ocr-check="'+i+'"]').checked)return;
      const kind=document.querySelector('[data-ocr-kind="'+i+'"]').value,tracked=['inventory','supply'].includes(kind);
      const sku=tracked?document.querySelector('[data-ocr-sku="'+i+'"]').value.trim():'';
      if(tracked&&!sku)throw new Error('Enter the actual SKU or choose the correct untracked purchase type.');
      const matches=tracked?ocrMatches(kind,sku):[];
      if(matches.length>1)throw new Error('Ambiguous SKU '+sku+'. Resolve before applying.');
      const item=matches[0];lines.push({kind,sku:item?.sku||sku,description:l.description,quantity:l.quantity,unit_cost:l.unit_cents/100,
        desktop_item_id:kind==='inventory'?item?.desktop_item_id||null:null,supply_id:kind==='supply'?item?.id||null:null,category:''});
    });
    if(!lines.length||lines.length>100)throw new Error('Select 1–100 verified candidates.');
    if(!confirm('Apply '+lines.length+' reviewed line(s) to the purchase draft? Check all totals and submit for PC approval separately.'))return;
    if(!ocrCurrent(s))return;
    purchaseLines=lines;
    if($('ocrFees').checked)for(const [k,id] of [['tax','purchaseTax'],['shipping','purchaseShipping'],['discount','purchaseDiscount']])if(s.parsed.fees[k]!=null)$(id).value=(s.parsed.fees[k]/100).toFixed(2);
    renderPurchaseLines();$('receiptOCRDialog').close();purchaseMessage('OCR lines added to draft. Verify vendor, purchase date, totals and receipt before submitting.');
  }catch(e){$('ocrProgress').textContent=e.message;alert(e.message);}
};
