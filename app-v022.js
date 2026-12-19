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
let currentPage = 'inventoryPage';
let reloadTimer = null;

function newOrder() {
  return {
    mobile_order_id: `MOB-${today().replaceAll('-','')}-${uid().slice(0,8).toUpperCase()}`,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    customer: { source_customer_id:null, name:'', phone:'', email:'' },
    order_date: today(), due_date: plusDays(7), discount_amount:0,
    tax_mode:'none', tax_rate:0, deposit_amount:0, deposit_method:'Cash',
    notes:'', production_notes:'', items:[]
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
  if (id === 'inventoryPage') renderInventory();
  if (id === 'orderPage') renderOrder();
  if (id === 'savedPage') renderOrdersPage();
  if (id === 'settingsPage') renderSettings();
  if (id === 'purchasePage') { renderPurchase(); loadPurchases(); }
}

document.querySelectorAll('.nav-btn').forEach(b => b.addEventListener('click', () => switchPage(b.dataset.page)));

async function configureClient() {
  if (!config.url || !config.key || !window.supabase?.createClient) {
    cloudClient = null; session = null; shop = null; updateStatus(); return;
  }
  try {
    if (realtimeChannel && cloudClient) await cloudClient.removeChannel(realtimeChannel).catch(() => {});
    realtimeChannel=null;
    cloudClient = window.supabase.createClient(config.url.trim(), config.key.trim(), {
      auth:{ persistSession:true, autoRefreshToken:true, detectSessionInUrl:true }
    });
    cloudClient.auth.onAuthStateChange((_event, newSession) => {
      session = newSession;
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
    shop = shopRows[0];

    const [invRes, custRes, orderRes] = await Promise.all([
      cloudClient.from('cv_inventory_items').select('*').eq('is_active', true).order('name'),
      cloudClient.from('cv_customers').select('*').eq('is_active', true).order('name'),
      cloudClient.from('cv_mobile_orders').select('id,mobile_order_id,customer_name,order_date,due_date,total_amount,sync_status,desktop_order_number,desktop_status,created_at').order('created_at',{ascending:false}).limit(50)
    ]);
    if (invRes.error) throw invRes.error;
    if (custRes.error) throw custRes.error;
    if (orderRes.error) throw orderRes.error;
    inventory = invRes.data || [];
    customers = custRes.data || [];
    cloudOrders = orderRes.data || [];
    save(STORAGE.inventory, inventory); save(STORAGE.customers, customers); save(STORAGE.cloudOrders, cloudOrders);
    save(STORAGE.lastSync, new Date().toISOString());
    await subscribeRealtime();
    updateStatus();
    renderInventory(); renderCustomers(); renderOrdersPage();
    if (currentPage === 'purchasePage') { renderPurchase(); loadPurchases(); }
    await syncPendingOrders();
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
    .on('postgres_changes',{event:'*',schema:'public',table:'cv_mobile_orders',filter:`shop_id=eq.${shop.id}`},() => scheduleReload(250))
    .on('postgres_changes',{event:'*',schema:'public',table:'cv_mobile_purchases',filter:`shop_id=eq.${shop.id}`},() => { if(currentPage==='purchasePage')loadPurchases(); })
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
  const currentId = current.customer?.source_customer_id;
  sel.innerHTML = '<option value="">Walk-in / New customer</option>' + customers.map((c,idx) => `<option value="${idx}">${esc(c.name)}${c.phone?` — ${esc(c.phone)}`:''}</option>`).join('');
  const idx = customers.findIndex(c => String(c.desktop_customer_id) === String(currentId));
  sel.value = idx >= 0 ? String(idx) : '';
}

$('customerSelect').onchange = (e) => {
  const c = customers[Number(e.target.value)];
  current.customer = c ? { source_customer_id:c.desktop_customer_id, name:c.name||'', phone:c.phone||'', email:c.email||'' } : { source_customer_id:null, name:'', phone:'', email:'' };
  fillOrderForm();
};

function captureOrder() {
  current.customer.name = $('customerName').value.trim();
  current.customer.phone = $('customerPhone').value.trim();
  current.customer.email = $('customerEmail').value.trim();
  current.order_date = $('orderDate').value || today(); current.due_date = $('dueDate').value || '';
  current.discount_amount = Number($('discount').value || 0); current.tax_mode = $('taxMode').value;
  current.tax_rate = Number($('taxRate').value || 0); current.deposit_amount = Number($('deposit').value || 0);
  current.deposit_method = $('depositMethod').value; current.notes = $('orderNotes').value; current.production_notes = $('productionNotes').value;
  current.updated_at = new Date().toISOString(); save(STORAGE.draft, current);
}

function fillOrderForm() {
  renderCustomers();
  $('customerName').value = current.customer?.name || ''; $('customerPhone').value = current.customer?.phone || ''; $('customerEmail').value = current.customer?.email || '';
  $('orderDate').value = current.order_date || today(); $('dueDate').value = current.due_date || '';
  $('discount').value = current.discount_amount || 0; $('taxMode').value = current.tax_mode || 'none'; $('taxRate').value = current.tax_rate || 0;
  $('deposit').value = current.deposit_amount || 0; $('depositMethod').value = current.deposit_method || 'Cash';
  $('orderNotes').value = current.notes || ''; $('productionNotes').value = current.production_notes || '';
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
  if (!navigator.onLine || !cloudClient || !session) {
    queueOfflineOrder(payload, 'Waiting for internet / sign-in'); resetOrder(false); switchPage('savedPage'); return;
  }
  $('submitOrderBtn').disabled = true; $('submitOrderBtn').textContent = 'Submitting...';
  try {
    const { data, error } = await cloudClient.rpc('cv_submit_mobile_order',{p_order:payload});
    if (error) throw error;
    alert(`Order submitted to cloud.\n${data?.mobile_order_id || payload.mobile_order_id}`);
    resetOrder(false); await reloadCloudData(); switchPage('savedPage');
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
    for (const order of [...pendingOrders]) {
      try {
        const { error } = await cloudClient.rpc('cv_submit_mobile_order',{p_order:order});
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
  $('pendingOrders').innerHTML = pendingOrders.length ? pendingOrders.map((o,idx) => { const t=orderTotals(o); return `<article class="order-card"><div class="row"><div class="grow"><h3>${esc(o.mobile_order_id)}</h3><div class="muted small">${esc(o.customer?.name||'Walk-in')} • ${money(t.total)} • ${o.items.length} line(s)</div>${o.last_error?`<div class="small" style="color:#ffd473">${esc(o.last_error)}</div>`:''}</div><button class="btn danger" data-delete-pending="${idx}">Remove</button></div></article>`; }).join('') : '<div class="empty">No offline orders waiting to sync.</div>';
  document.querySelectorAll('[data-delete-pending]').forEach(btn => btn.onclick = () => { if(confirm('Remove this queued order from the tablet?')) { pendingOrders.splice(Number(btn.dataset.deletePending),1); save(STORAGE.pending,pendingOrders); renderOrdersPage(); renderInventory(); } });
  $('cloudOrders').innerHTML = cloudOrders.length ? cloudOrders.map(o => `<article class="order-card"><div class="row"><div class="grow"><h3>${esc(o.mobile_order_id)}</h3><div class="muted small">${esc(o.customer_name||'Walk-in')} • ${money(o.total_amount)} • ${esc(o.order_date||'')}</div><div class="meta"><span class="chip ${o.sync_status==='synced_to_desktop'?'good':o.sync_status==='cancelled'?'bad':'warn'}">${esc(o.sync_status.replaceAll('_',' '))}</span>${o.desktop_order_number?`<span class="chip">PC: ${esc(o.desktop_order_number)}</span>`:''}${o.desktop_status?`<span class="chip">${esc(o.desktop_status)}</span>`:''}</div></div>${o.sync_status==='submitted'?`<button class="btn danger" data-cancel-cloud="${o.id}">Cancel</button>`:''}</div></article>`).join('') : '<div class="empty">No cloud orders yet.</div>';
  document.querySelectorAll('[data-cancel-cloud]').forEach(btn => btn.onclick = async () => { if (!confirm('Cancel this cloud order before the PC receives it?')) return; try { const {error}=await cloudClient.rpc('cv_cancel_mobile_order',{p_order_id:btn.dataset.cancelCloud}); if(error)throw error; await reloadCloudData(); } catch(err){ alert(err.message||err); } });
}
$('syncQueueBtn').onclick = syncPendingOrders;

function renderSettings() {
  $('supabaseUrl').value = config.url || ''; $('supabaseKey').value = config.key || '';
  const signed = !!session?.user;
  $('signedInBox').classList.toggle('hidden',!signed); $('signInBox').classList.toggle('hidden',signed);
  if (signed) $('signedInEmail').textContent = session.user.email || 'Signed in';
  $('offlineInfo').textContent = `Cached inventory: ${inventory.length} • Cached customers: ${customers.length} • Pending offline orders: ${pendingOrders.length}`;
}

$('saveCloudConfigBtn').onclick = async () => {
  const url = $('supabaseUrl').value.trim().replace(/\/$/,''); const key = $('supabaseKey').value.trim();
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) return alert('Enter the Supabase Project URL from your project settings.');
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return alert('Enter the Supabase publishable key, not a secret or service key.');
  config={url,key}; save(STORAGE.config,config); await configureClient(); alert('Cloud connection saved on this device.');
};
$('clearCloudConfigBtn').onclick = async () => { if(!confirm('Remove the Supabase connection from this tablet? Cached data and queued orders will remain.'))return; if(cloudClient)await cloudClient.auth.signOut().catch(()=>{}); localStorage.removeItem(STORAGE.config); config={url:'',key:''}; cloudClient=null;session=null;shop=null;updateStatus();renderSettings(); };
$('signInBtn').onclick = async () => { if(!cloudClient)return alert('Save the Supabase connection first.'); const email=$('loginEmail').value.trim(),password=$('loginPassword').value; if(!email||!password)return alert('Enter your email and password.'); try { const {data,error}=await cloudClient.auth.signInWithPassword({email,password}); if(error)throw error; session=data.session; await reloadCloudData(); alert('Signed in.'); } catch(err){alert(err.message||err);} };
$('signOutBtn').onclick = async () => { if(cloudClient){if(realtimeChannel)await cloudClient.removeChannel(realtimeChannel).catch(()=>{});realtimeChannel=null;await cloudClient.auth.signOut();} session=null;shop=null;updateStatus();renderSettings(); };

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
$('purchaseDate').value=today();
function renderPurchase() {
  const selected=$('purchasePicker').value;
  $('purchasePicker').innerHTML='<option value="">New / unlisted SKU</option>'+inventory.map(i=>`<option value="${esc(i.id)}">${esc([i.sku,i.name,i.color,i.size].filter(Boolean).join(' — '))}</option>`).join('');
  if (inventory.some(i=>i.id===selected)) $('purchasePicker').value=selected;
  $('purchaseFormPanel').classList.toggle('hidden',!!purchasePending);
  $('purchaseRetryPanel').classList.toggle('hidden',!purchasePending);
  renderPurchaseLines();
}
$('purchasePicker').onchange=()=>{
  const item=inventory.find(i=>i.id===$('purchasePicker').value);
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
  $('purchaseLines').innerHTML=purchaseLines.map((l,i)=>`<div class="line"><div><strong>${esc(l.sku)} — ${esc(l.description)}</strong><div class="muted">${l.quantity} × ${money(l.unit_cost)}</div><button class="btn danger" data-remove-purchase="${i}">Remove</button></div><strong>${money(l.quantity*l.unit_cost)}</strong></div>`).join('');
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
    const item=inventory.find(i=>i.id===$('purchasePicker').value);
    const sku=$('purchaseSku').value.trim(),description=$('purchaseDescription').value.trim(),qty=Number($('purchaseQty').value);
    if(!sku||!description||!Number.isInteger(qty)||qty<1||qty>100000||$('purchaseCost').value==='')throw new Error('Enter SKU, description, quantity and unit cost.');
    if(item && sku!==item.sku) throw new Error('SKU must match the selected item. Choose New / unlisted SKU to enter a new one.');
    purchaseLines.push({desktop_item_id:item?.desktop_item_id||null,sku,description,quantity:qty,unit_cost:numericInput('purchaseCost')});
    $('purchasePicker').value='';$('purchaseSku').value='';$('purchaseDescription').value='';$('purchaseQty').value=1;$('purchaseCost').value='';
    renderPurchaseLines();purchaseMessage('');
  }catch(e){purchaseMessage(e.message);alert(e.message);}
};
async function loadPurchases() {
  if (!cloudClient||!session||!navigator.onLine) { $('purchaseHistory').textContent='Connect to load purchase requests.'; return; }
  try {
    const {data,error}=await cloudClient.from('cv_mobile_purchases').select('mobile_purchase_id,payload,status,desktop_record_number,created_at').order('created_at',{ascending:false}).limit(50);
    if(error)throw error;
    $('purchaseHistory').innerHTML=(data||[]).map(p=>`<article class="order-card"><h3>${esc(p.payload.vendor||'Purchase')}</h3><div class="muted small">${esc(p.mobile_purchase_id)} · ${esc(p.payload.purchase_date)}</div><div class="meta"><span class="chip">${esc(p.status)}</span>${p.desktop_record_number?`<span class="chip">PC: ${esc(p.desktop_record_number)}</span>`:''}</div></article>`).join('')||'<div class="empty">No purchase requests yet.</div>';
  } catch(e){$('purchaseHistory').textContent='Unable to load purchases. Verify desktop migration 003.';}
}
let purchaseSending=false;
async function sendPurchase() {
  if(purchaseSending||!purchasePending)return;
  if(!cloudClient||!session||!navigator.onLine)return alert('Connect and sign in to submit purchases.');
  // Prevent an uncertain request being retried to a different shop.
  if(purchasePending.shop_id!==shop?.id)return alert('Sign in to the original CV shop to retry this request.');
  purchaseSending=true;$('retryPurchase').disabled=true;purchaseMessage('Submitting…',true);
  try {
    const {error}=await cloudClient.rpc('cv_submit_mobile_purchase',{p_purchase:purchasePending.payload});
    if(error)throw error;
    purchasePending=null;localStorage.removeItem(purchasePendingKey);purchaseLines=[];
    ['purchaseVendor','purchaseInvoice','purchaseNotes'].forEach(id=>$(id).value='');
    ['purchaseTax','purchaseShipping','purchaseDiscount'].forEach(id=>$(id).value='0');
    renderPurchase();purchaseMessage('Purchase submitted. Awaiting PC approval.');await loadPurchases();alert('Purchase submitted. Approve it on the PC to receive inventory.');
  }catch(e){const msg='Submission not confirmed. Your request is saved for retry. '+String(e?.message||'Unable to contact server.');purchaseMessage(msg,true);alert(msg);}
  finally{purchaseSending=false;$('retryPurchase').disabled=false;}
}
$('submitPurchase').onclick=()=>{
  try {
    if(!cloudClient||!session||!navigator.onLine||!shop)return alert('Connect and sign in first.');
    const vendor=$('purchaseVendor').value.trim();
    if(!vendor||!$('purchaseDate').value)throw new Error('Enter a vendor and purchase date.');
    if($('purchaseSku').value.trim()||$('purchaseDescription').value.trim()||$('purchaseCost').value.trim()||$('purchasePicker').value)throw new Error('Tap Add Purchase Line to save the item you entered before submitting.');
    if(!purchaseLines.length)throw new Error('Add at least one purchase line before submitting.');
    const tax=numericInput('purchaseTax'),shipping=numericInput('purchaseShipping'),discount=numericInput('purchaseDiscount');
    if(discount>purchaseLines.reduce((s,l)=>s+l.quantity*l.unit_cost,0)+tax+shipping)throw new Error('Discount exceeds purchase total.');
    const payload={mobile_purchase_id:'PUR-'+uid(),vendor,purchase_date:$('purchaseDate').value,invoice_number:$('purchaseInvoice').value.trim(),items:purchaseLines,tax,shipping,discount,notes:$('purchaseNotes').value.trim()};
    purchasePending={shop_id:shop.id,payload};save(purchasePendingKey,purchasePending);renderPurchase();sendPurchase();
  }catch(e){purchaseMessage(e.message);alert(e.message);}
};
$('retryPurchase').onclick=sendPurchase;
$('refreshPurchases').onclick=loadPurchases;

(async function boot(){ renderSettings(); renderInventory(); renderOrder(); renderOrdersPage(); updateStatus(); await configureClient(); })();
