const $ = id => document.getElementById(id);
const api = (channel, value) => window.monitor[channel](value);
const PAGE_SIZE = 40;
const bankDate = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Yangon',
});
const bankDateTime = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23', timeZone: 'Asia/Yangon',
});
const money = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });

let data = { rows: [], withdrawals: [], accounts: [], phones: [], pairings: [], monitoring: true };
// The window's two lists. The tabs above them choose which one shows, and each
// keeps its own filter, search and page.
const lists = [
  {
    id: 'payment',
    rows: () => data.rows,
    filters: { all: () => true, review: isAttention, queue: isQueued, matched: row => row.status === 'matched' },
    words: row => [row.txCode, row.counterparty, row.counterpartyAccount, row.text],
    time: row => row.occurredAt || row.postedAt || row.capturedAt,
    draw: paymentRow,
    count: number => `${number.toLocaleString()} payment${number === 1 ? '' : 's'} tracked`,
    allAccounts: 'All receiving accounts',
    none: ['No payments yet', 'Payment alerts will appear here when a phone is connected.'],
    noneFound: ['No payments found', 'Try a different receiving account, search or payment status.'],
  },
  {
    id: 'withdrawal',
    rows: () => data.withdrawals,
    filters: { all: () => true, review: row => row.needsPerson, unsent: row => row.outcome === 'BLOCKED', approved: isApproved },
    words: row => [row.txCode, row.recipientName, row.phoneNumber],
    time: row => row.occurredAt || row.startedAt,
    draw: withdrawalRow,
    count: number => `${number.toLocaleString()} withdrawal${number === 1 ? '' : 's'}`,
    allAccounts: 'All paying accounts',
    none: ['No withdrawals yet', 'A withdrawal appears here when a phone starts to pay it.'],
    noneFound: ['No withdrawals found', 'Try a different paying account, search or status.'],
  },
].map(list => ({ ...list, filter: 'all', page: 0 }));
let shownList = lists[0];
let selectedPayment;
let receipt;
let toastTimer;
let renderedPhones;
let renderedDashboardPhones;
let renderedAppWarning;
let renderedAccountNotes;
let refreshingAccounts = false;
let lastAccountRefresh = 0;
let editingPhone;
let editingPinAccount;
let editingNotesAccount;
const busyButtons = new Set();

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function amountOf(row) {
  return row.amount == null ? '—' : `${money.format(row.amount)} MMK`;
}

function stamp(date) {
  return date ? bankDate.format(new Date(date)) : '—';
}

function localInput(date) {
  if (!date) return '';
  const fields = Object.fromEntries(bankDateTime.formatToParts(new Date(date)).map(part => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}`;
}

const labels = {
  unassigned: 'Pair receiving account',
  'needs-receipt': 'Needs receipt',
  queued: 'Queued',
  stored: 'Waiting for deposit',
  matched: 'Matched',
  ambiguous: 'Needs match review',
  rejected: 'Needs correction',
};

function statusOf(row) {
  if (row.status === 'matched' && row.matchStatus && row.matchStatus !== 'MATCHED') return 'Matched · review';
  return labels[row.status] ?? row.status;
}

function badge(row) {
  return element('span', statusOf(row), `badge ${row.status}`);
}

function isAttention(row) { return ['unassigned', 'needs-receipt', 'ambiguous', 'rejected'].includes(row.status); }
function isQueued(row) { return row.status === 'queued' || row.detailsPending || (row.screenshotWanted && row.hasEvidence && !row.evidenceUploaded); }

function isApproved(row) { return ['RECEIPT_SAVED', 'SETTLED'].includes(row.outcome); }

// How a withdrawal stands: the words and the color of its badge, and why. It has
// no outcome while its payout is open.
function withdrawalState(row) {
  if (isApproved(row)) {
    return { label: 'Approved', color: 'matched', note: row.hasReceipt ? undefined : 'Finished in MyanFlix admin.' };
  }
  if (row.outcome === 'BLOCKED') return { label: 'Not sent', color: 'rejected', note: row.reason ?? 'The bank did not pay.' };
  if (row.outcome) return { label: 'Closed', color: 'closed', note: 'Closed in MyanFlix admin.' };
  if (!row.needsPerson) return { label: 'In progress', color: 'queued', note: row.reason };
  return { label: 'Needs a person', color: 'needs-receipt', note: row.reason ?? 'Check this payment in MyanFlix admin.' };
}

function phoneName(device) {
  return `${device.name || device.model || 'Samsung'} · ${device.serial}`;
}

// Reading or pasting a receipt by hand works with KBZPay receipts only.
function pairedPhoneOptions(connectedOnly = false) {
  return data.phones.filter(device => device.pairing?.wallet === 'kbzpay' && (!connectedOnly || device.state === 'device'))
    .map(device => [device.serial, `${device.pairing.accountLabel} · ${phoneName(device)}`]);
}

function fillOptions(control, options, placeholder, preferred) {
  const signature = JSON.stringify([options, placeholder]);
  const choice = preferred ?? control.value;
  if (control.dataset.options !== signature) {
    control.replaceChildren(new Option(placeholder, ''), ...options.map(([id, label]) => new Option(label, id)));
    control.dataset.options = signature;
  }
  if (choice !== control.value) control.value = options.some(([id]) => id === choice) ? choice : '';
}

const phoneConnectionLabels = {
  device: 'Connected',
  disconnected: 'Disconnected',
  unauthorized: 'Allow USB debugging',
  unknown: 'Status unavailable',
};

// Why a phone's bank account cannot be used right now, and what to do about it.
const appWarnings = {
  closed: { status: 'Not open', detail: app => `${app} is not open.` },
  attention: { status: 'Not ready', detail: app => `${app} is open, but not ready. Sign in or go to Home on the phone.` },
  locked: { status: 'Phone locked', detail: () => 'The phone is locked. Unlock it.' },
  missing: { status: 'Not installed', detail: app => `${app} is not installed on this phone.` },
};

function appWarning(device) {
  return data.monitoring && device.state === 'device' ? appWarnings[device.bankApp?.state] : undefined;
}

function walletStatus(device) {
  if (device.state !== 'device') return 'Inactive';
  if (device.bankApp?.opening) return 'Opening';
  if (!data.monitoring) return 'Paused';
  const warning = appWarning(device);
  if (warning) return warning.status;
  if (device.listening === false) return 'Check alerts';
  return device.listening ? 'Monitoring' : 'Checking';
}

function phoneWarning(device) {
  if (device.state !== 'device' || !data.monitoring) return;
  return device.listening === false ? device.label : device.warning;
}

function walletPanel(name, state, details) {
  const panel = element('div', undefined, 'wallet-panel');
  panel.dataset.wallet = name;
  const icon = element('span', name[0], 'wallet-icon');
  icon.setAttribute('aria-hidden', 'true');
  const heading = element('div', undefined, 'wallet-heading');
  const status = element('span', state, 'wallet-status');
  if (state === 'Monitoring') status.classList.add('active');
  if (state === 'Check alerts' || Object.values(appWarnings).some(warning => warning.status === state)) {
    status.classList.add('warning');
  }
  heading.append(element('strong', name), status);
  const body = element('div', undefined, 'wallet-body');
  body.append(heading);
  if (details) body.append(details);

  panel.append(icon, body);
  return panel;
}

function renderDashboardPhones() {
  const phones = data.phones.toSorted((left, right) => left.serial.localeCompare(right.serial));
  const signature = JSON.stringify(phones.map(device => [
    device.serial, device.name, device.model, device.state, device.pairing?.accountLabel,
    device.pairing && walletStatus(device), phoneWarning(device),
    device.pairing?.paymentAccountId, device.pairing?.baseUrl, device.pinSaved, device.pinUpTo, device.pinFailed,
    device.receiptStatus, device.tap?.label, device.payoutStatus, device.payoutNeedsPerson, device.pairing?.notes,
  ]));
  if (signature === renderedDashboardPhones) return;
  renderedDashboardPhones = signature;

  const list = $('dashboard-phones');
  list.hidden = phones.length === 0;
  list.replaceChildren(...phones.map(device => {
    const item = element('li', undefined, 'dashboard-phone');
    const header = element('div', undefined, 'phone-heading');
    const info = element('div', undefined, 'phone-info');
    const status = element('span', phoneConnectionLabels[device.state] ?? 'Offline', 'usb-badge');
    status.dataset.state = device.state;
    info.append(element('strong', device.name || phoneName(device)), status);
    if (device.tap?.label) info.append(element('span', device.tap.label, 'secondary'));

    const { pairing } = device;
    const open = element('button', pairing ? `Open ${pairing.walletName}` : 'Choose account', 'btn');
    open.type = 'button';
    open.disabled = device.state !== 'device' || Boolean(device.bankApp?.opening);
    open.setAttribute('aria-label', `${open.textContent} on ${device.name || phoneName(device)}`);
    open.classList.toggle('open-bank', Boolean(pairing));
    open.addEventListener('click', () => (pairing ? openBankApps(open, device.serial) : openSettings(device.serial)));
    header.append(info, open);
    if (!pairing) {
      item.append(header, element('p', 'No bank account chosen for this phone yet.', 'phone-unpaired secondary'));
      return item;
    }

    const details = element('div', undefined, 'dashboard-phone-details');
    if (pairing.accountLabel) details.append(element('span', pairing.accountLabel, 'secondary'));
    const warning = phoneWarning(device);
    if (warning) details.append(element('span', warning, 'wallet-warning'));
    const note = pairing.notes;
    if (note) details.append(element('span', note, 'secondary account-note-text'));
    if (device.pinFailed) {
      details.append(element(
        'span',
        'WavePay did not confirm the payment after the saved PIN. Check the phone, then add the PIN again.',
        'wallet-warning',
      ));
    }
    const upTo = device.pinUpTo ? ` · pays up to ${money.format(device.pinUpTo)} Ks` : '';
    const pin = element('button', device.pinSaved ? `PIN saved${upTo} · Manage` : 'PIN not saved · Add', 'text-button');
    pin.type = 'button';
    pin.setAttribute('aria-label', `${pin.textContent} for ${device.name || phoneName(device)}`);
    pin.addEventListener('click', () => {
      openSettings(device.serial);
      openAccountPin(device);
    });
    details.append(pin);
    if (device.receiptStatus) details.append(element('span', device.receiptStatus, 'secondary'));
    if (device.payoutStatus) {
      details.append(element('span', device.payoutStatus, device.payoutNeedsPerson ? 'wallet-warning' : 'secondary'));
    }
    item.append(header, walletPanel(pairing.walletName, walletStatus(device), details));
    return item;
  }));
}

function renderAppWarning() {
  const phones = data.phones.filter(appWarning);
  const lines = phones.map(device => [device.name || phoneName(device), appWarning(device).detail(device.pairing.walletName)]);
  const signature = JSON.stringify(lines);
  if (signature === renderedAppWarning) return;
  renderedAppWarning = signature;
  $('app-warning').hidden = lines.length === 0;
  $('app-warning-title').textContent = lines.length === 1
    ? 'This phone’s bank account is not open yet'
    : 'These phones’ bank accounts are not open yet';
  $('app-warning-list').replaceChildren(...lines.map(([name, detail]) => {
    const line = element('li');
    line.append(element('strong', name), ` · ${detail}`);
    return line;
  }));
}

function openBankApps(button, phoneSerial) {
  void action(button, async () => {
    const results = await api('open-bank-apps', phoneSerial);
    const phonesWith = (...states) => results.filter(result => states.includes(result.state)).map(result => {
      const device = data.phones.find(item => item.serial === result.phoneSerial);
      return device ? device.name || phoneName(device) : result.phoneSerial;
    }).join(', ');
    const waiting = phonesWith('closed', 'attention', 'locked', 'missing');
    const busy = phonesWith('busy');
    const failed = phonesWith('failed');
    const lines = [];
    if (waiting) lines.push(`${waiting}: please finish on the phone.`);
    if (busy) lines.push(`${busy}: a withdrawal is running, so nothing was opened.`);
    if (failed) lines.push(`${failed}: no answer. Check the USB cable.`);
    if (!lines.length) lines.push(results.length === 1 ? `${results[0].app} is open.` : 'All bank apps are open.');
    message(lines.join(' '), Boolean(failed));
  });
}

function render() {
  $('monitor-toggle').textContent = data.monitoring ? 'Pause monitoring' : 'Resume monitoring';
  const connected = data.phones.filter(device => device.state === 'device');
  const paired = connected.filter(device => device.pairing);
  const connectedCount = connected.length;
  const usbLabel = connectedCount ? `${connectedCount} phone${connectedCount === 1 ? '' : 's'} connected`
    : data.phones.find(device => device.state === 'unauthorized')?.label ??
      data.phones.find(device => device.state === 'offline')?.label ?? data.usbStatus;
  $('phone-status').textContent = usbLabel;
  $('phone-status').classList.toggle('good', connectedCount > 0);
  const pairedCount = data.pairings.length;
  const accountLabel = pairedCount ? `${pairedCount} phone${pairedCount === 1 ? '' : 's'} paired` : 'No accounts paired';
  $('account-status').textContent = data.monitoring ? accountLabel : `${accountLabel} · Monitoring paused`;
  renderDashboardPhones();
  renderAppWarning();
  for (const button of [$('open-bank-apps'), $('app-warning-open')]) {
    button.disabled = busyButtons.has(button) || paired.length === 0;
  }
  $('server-status').textContent = data.syncing ? 'Syncing payments' : data.serverStatus;
  $('server-status').classList.toggle('good', data.serverStatus === 'Connected');
  $('sync-now').disabled = data.syncing || !data.tokenSaved;
  const automaticTap = data.monitoring && paired.length > 0;
  $('tap-status').textContent = automaticTap ? `Automatic on ${paired.length} phone${paired.length === 1 ? '' : 's'}`
    : data.monitoring ? 'Waiting for a paired phone' : 'Monitoring paused';
  $('tap-status').classList.toggle('good', automaticTap);
  $('setup-card').hidden = Boolean(pairedCount && paired.length === connectedCount);
  if ($('settings-dialog').open) {
    renderSettingsPhones();
    renderAccountNotes();
  }
  if ($('receipt-dialog').open) renderReceiptPhones();
  if ($('import-dialog').open) fillImportOptions();
  $('payment-actions').hidden = shownList.id !== 'payment';
  lists.forEach(renderList);
}

function renderList(list) {
  const part = name => $(`${list.id}-${name}`);
  const everything = list.rows();
  const shown = list === shownList;
  part('list').hidden = !shown;
  part('tab').setAttribute('aria-pressed', shown ? 'true' : 'false');
  part('tab').classList.toggle('chosen', shown);
  // The other list is out of sight, so its tab says when it needs a person.
  const waiting = everything.filter(list.filters.review).length;
  part('alert').hidden = waiting === 0;
  part('alert').textContent = waiting;
  part('alert').setAttribute('aria-label', ` · ${waiting} need${waiting === 1 ? 's' : ''} attention`);

  const accountOptions = new Map();
  for (const row of everything) {
    if (row.paymentAccountId && row.accountLabel) accountOptions.set(row.paymentAccountId, row.accountLabel);
  }
  for (const pairing of data.pairings) accountOptions.set(pairing.paymentAccountId, pairing.accountLabel);
  const accountFilter = part('account-filter');
  fillOptions(accountFilter, [...accountOptions.entries()], list.allAccounts);
  const rows = accountFilter.value ? everything.filter(row => row.paymentAccountId === accountFilter.value) : everything;
  part('count').textContent = list.count(rows.length);
  for (const button of part('list').querySelectorAll('[data-filter]')) {
    const { filter } = button.dataset;
    button.querySelector('span').textContent = rows.filter(list.filters[filter]).length;
    button.setAttribute('aria-pressed', filter === list.filter ? 'true' : 'false');
    button.classList.toggle('chosen', filter === list.filter);
  }

  const term = part('search').value.trim().toLowerCase();
  const found = row => !term || list.words(row).some(value => value?.toLowerCase().includes(term));
  const visible = rows.filter(row => list.filters[list.filter](row) && found(row))
    .sort((a, b) => new Date(list.time(b)) - new Date(list.time(a)));

  const [emptyTitle, emptyCopy] = everything.length ? list.noneFound : list.none;
  part('empty').hidden = visible.length > 0;
  part('empty-title').textContent = emptyTitle;
  part('empty-copy').textContent = emptyCopy;
  list.page = Math.min(list.page, Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1));
  const from = list.page * PAGE_SIZE;
  const slice = visible.slice(from, from + PAGE_SIZE);
  part('paging').hidden = visible.length <= PAGE_SIZE;
  part('page-label').textContent = `${from + 1}–${from + slice.length} of ${visible.length}`;
  part('previous').disabled = list.page === 0;
  part('next').disabled = from + PAGE_SIZE >= visible.length;
  const signature = JSON.stringify(slice);
  if (signature !== list.drawn) {
    part('rows').replaceChildren(...slice.map(list.draw));
    list.drawn = signature;
  }
}

function paymentRow(row) {
  const tr = document.createElement('tr');
  const when = element('td', stamp(row.occurredAt || row.postedAt || row.capturedAt));
  if (!row.occurredAt) when.append(element('span', 'Phone alert', 'row-sub'));
  const code = element('td');
  code.append(element('span', row.txCode ?? '—', 'mono'));
  if (row.txCode) code.append(element('span', `Last six · ${row.txCode.slice(-6)}`, 'row-sub mono'));
  const account = element('td', row.accountLabel || 'Awaiting pairing');
  const sender = element('td', row.counterparty || '—');
  if (row.counterpartyAccount) sender.append(element('span', row.counterpartyAccount, 'row-sub mono'));
  const amount = element('td', amountOf(row), 'money');
  const status = element('td');
  status.append(badge(row));
  const action = element('td');
  const view = element('button', 'View', 'text-button');
  view.setAttribute('aria-label', `View payment ${row.txCode || stamp(row.postedAt || row.capturedAt)}`);
  view.addEventListener('click', () => openPayment(row.id));
  action.append(view);
  tr.append(when, code, account, sender, amount, status, action);
  return tr;
}

function withdrawalRow(row) {
  const tr = document.createElement('tr');
  const when = element('td', stamp(row.occurredAt || row.startedAt));
  if (!row.occurredAt) when.append(element('span', 'Started', 'row-sub'));
  const code = element('td');
  code.append(element('span', row.txCode ?? '—', 'mono'));
  if (row.txCode) code.append(element('span', `Last six · ${row.txCode.slice(-6)}`, 'row-sub mono'));
  const receiver = element('td', row.recipientName || '—');
  if (row.phoneNumber) receiver.append(element('span', row.phoneNumber, 'row-sub mono'));
  const { label, color, note } = withdrawalState(row);
  const status = element('td', undefined, 'withdrawal-status');
  status.append(element('span', label, `badge ${color}`));
  if (note) status.append(element('span', note, 'row-sub'));
  const action = element('td');
  const view = element('button', 'View', 'text-button');
  view.setAttribute('aria-label', `View withdrawal ${row.txCode || stamp(row.startedAt)}`);
  view.addEventListener('click', () => openWithdrawal(row.id));
  action.append(view);
  tr.append(when, code, element('td', row.accountLabel || '—'), receiver,
    element('td', amountOf(row), 'money'), status, action);
  return tr;
}

function message(text, error = false) {
  clearTimeout(toastTimer);
  const toast = $('toast');
  toast.textContent = text;
  toast.classList.toggle('error', error);
  (document.querySelector('dialog[open]') ?? document.body).append(toast);
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 8400 : 4400);
}

async function action(button, work) {
  if (button) {
    if (busyButtons.has(button)) return;
    busyButtons.add(button);
    button.disabled = true;
  }
  try {
    await work();
    data = await api('snapshot');
    render();
  } catch (error) {
    message(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true);
  } finally {
    if (button) {
      busyButtons.delete(button);
      button.disabled = false;
    }
    render();
  }
}

function renderSettingsPhones(preferred) {
  const form = $('pair-form');
  const phoneOptions = data.phones.filter(device => device.state === 'device').map(device => [device.serial, phoneName(device)]);
  const phonePicker = form.elements.phoneSerial;
  const before = phonePicker.value;
  fillOptions(phonePicker, phoneOptions, 'Choose a connected phone', preferred ?? (before || (phoneOptions.length === 1 ? phoneOptions[0][0] : '')));
  if (before !== phonePicker.value) {
    const pairing = data.phones.find(device => device.serial === phonePicker.value)?.pairing;
    fillAccountOptions(pairing?.paymentAccountId ?? '');
  } else {
    fillAccountOptions();
  }
  const signature = JSON.stringify(data.phones.map(device => [
    device.serial, device.model, device.name, device.label, device.pairing?.accountLabel,
    device.pairing?.paymentAccountId, device.pinSaved,
  ]));
  if (signature === renderedPhones) return;
  renderedPhones = signature;
  $('phone-list').replaceChildren(...data.phones.map(device => {
    const row = element('li');
    row.append(element('strong', phoneName(device)), element('span', device.label, 'secondary'));
    const account = element('span', device.pairing ? `${device.pairing.walletName} · ` : 'Awaiting pairing', 'device-account');
    if (device.pairing) account.append(element('span', device.pairing.accountLabel));
    row.append(account);
    const actions = element('div', undefined, 'device-actions');
    const rename = element('button', 'Rename', 'text-button');
    rename.type = 'button';
    rename.setAttribute('aria-label', `Rename ${phoneName(device)}`);
    rename.addEventListener('click', () => openPhoneName(device));
    actions.append(rename);
    if (device.pairing) {
      const pin = element('button', device.pinSaved ? 'Manage PIN' : 'Add PIN', 'text-button');
      pin.type = 'button';
      pin.setAttribute('aria-label', `${device.pinSaved ? 'Manage' : 'Add'} PIN for ${device.pairing.accountLabel}`);
      pin.addEventListener('click', () => openAccountPin(device));
      actions.append(pin);
    }
    row.append(actions);
    return row;
  }));
}

function openPhoneName(device) {
  closeAccountPin();
  editingPhone = device.serial;
  const form = $('phone-name-form');
  form.elements.phoneName.value = device.name ?? '';
  $('phone-name-note').textContent = `Leave blank to use ${device.model || 'Samsung'} · ${device.serial}.`;
  form.hidden = false;
  form.elements.phoneName.focus();
}

function openAccountPin(device) {
  closePhoneName();
  const form = $('account-pin-form');
  const { baseUrl, paymentAccountId, accountLabel, wallet, walletName } = device.pairing;
  const { pin, upTo } = form.elements;
  const wave = wallet === 'wavepay';
  editingPinAccount = { phoneSerial: device.serial, baseUrl, paymentAccountId };
  form.reset();
  $('account-pin-title').textContent = `${device.name || phoneName(device)} · ${accountLabel}`;
  $('account-pin-label').textContent = `${walletName} PIN`;
  pin.pattern = wave ? '[0-9]{4}' : '[0-9]+';
  pin.maxLength = wave ? 4 : 16;
  $('account-pin-limit').hidden = !wave;
  if (device.pinUpTo) upTo.value = device.pinUpTo;
  $('account-pin-note').textContent = [
    device.pinSaved
      ? 'PIN saved on this computer. Enter a new PIN to replace it.'
      : 'The PIN is saved locally using your computer’s credential protection.',
    wave && 'Bank Monitor types it on the phone by itself, up to this amount. For more, a person types it. If WavePay does not accept it, Bank Monitor stops using it.',
  ].filter(Boolean).join(' ');
  $('save-account-pin').textContent = device.pinSaved ? 'Replace PIN' : 'Save PIN';
  $('remove-account-pin').hidden = !device.pinSaved && !device.pinFailed;
  form.hidden = false;
  form.scrollIntoView({ block: 'nearest' });
  pin.focus();
}

function closeAccountPin() {
  editingPinAccount = undefined;
  const form = $('account-pin-form');
  form.reset();
  form.hidden = true;
}

function changeAccountPin(button, pin, upTo) {
  const account = editingPinAccount;
  if (!account) return;
  const form = $('account-pin-form');
  const controls = [...form.querySelectorAll('button, input')];
  controls.forEach(control => { control.disabled = true; });
  form.reset();
  void action(button, async () => {
    try {
      data = await api('save-account-pin', { ...account, pin, upTo });
      if (editingPinAccount === account) closeAccountPin();
      message(pin === null ? 'Saved PIN removed.' : 'PIN saved on this computer.');
    } finally {
      controls.forEach(control => { control.disabled = false; });
    }
  });
}

function closePhoneName() {
  editingPhone = undefined;
  $('phone-name-form').hidden = true;
}

function fillAccountOptions(preferred) {
  const control = $('pair-form').elements.account;
  $('refresh-accounts').disabled = refreshingAccounts || !data.tokenSaved;
  const options = data.accounts.map(account => [
    account.id, [account.walletName, account.subname, account.accountName, account.accountNumber].filter(Boolean).join(' · '),
  ]);
  const placeholder = data.accounts.length ? 'Select a receiving account'
    : data.tokenSaved ? 'No active KBZPay or WavePay accounts found' : 'Connect MyanFlix to load accounts';
  fillOptions(control, options, placeholder, preferred);
}

async function refreshAccountOptions() {
  if (!data.tokenSaved || refreshingAccounts) return;
  const status = $('account-refresh-status');
  refreshingAccounts = true;
  lastAccountRefresh = Date.now();
  fillAccountOptions();
  try {
    data = await api('refresh-accounts');
    status.hidden = true;
  } catch (error) {
    status.textContent = error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    status.hidden = false;
  } finally {
    refreshingAccounts = false;
    render();
  }
}

function renderAccountNotes() {
  const accounts = data.noteAccounts ?? [];
  const signature = JSON.stringify([data.baseUrl, accounts]);
  if (signature === renderedAccountNotes) return;
  renderedAccountNotes = signature;
  $('bank-account-notes-empty').hidden = accounts.length > 0;
  $('bank-account-notes').replaceChildren(...accounts.map(account => {
    const row = element('li');
    const edit = element('button', 'Edit notes', 'text-button');
    edit.type = 'button';
    edit.setAttribute('aria-label', `Edit notes for ${account.label}`);
    edit.addEventListener('click', () => openAccountNotes(account));
    row.append(element('strong', `${account.walletName} · ${account.label}`), edit,
      element('p', account.notes || 'No notes saved.', 'account-note-text'));
    return row;
  }));
}

function openAccountNotes(account) {
  editingNotesAccount = { paymentAccountId: account.paymentAccountId, baseUrl: data.baseUrl };
  $('account-notes-title').textContent = `Notes for ${account.label}`;
  const notes = $('account-notes-form').elements.notes;
  notes.value = account.notes;
  $('account-notes-dialog').showModal();
  notes.focus();
}

function openSettings(serial) {
  const form = $('server-form');
  form.elements.baseUrl.value = data.baseUrl ?? 'http://localhost:3001/api';
  form.elements.token.value = '';
  form.elements.token.placeholder = data.tokenSaved ? 'Saved · enter a new token to replace it' : 'Enter Bank Monitor token';
  renderSettingsPhones(serial);
  renderAccountNotes();
  $('settings-dialog').showModal();
  void refreshAccountOptions();
}

function openPayment(id) {
  const row = data.rows.find(payment => payment.id === id);
  if (!row) return;
  selectedPayment = row;
  const target = $('payment-detail');
  const list = detailList([
    ['Txn ID', row.txCode], ['Last six', row.txCode?.slice(-6)], ['Receiving account', row.accountLabel],
    ['Phone', row.phoneName ? `${row.phoneName} · ${row.phoneSerial}` : row.phoneSerial],
    ['Bank time', row.occurredAt && `${stamp(row.occurredAt)} Yangon`],
    ['Phone alert', row.postedAt && `${stamp(row.postedAt)} Yangon`],
    ['Amount', row.amount && `${money.format(row.amount)} MMK`], ['Sender', row.counterparty],
    ['Sender account', row.counterpartyAccount], ['Source', row.source],
    ['Receipt image', row.evidenceUploaded ? 'On file in MyanFlix' : row.hasEvidence ? 'Saved on this desktop' : '—'],
  ]);
  const heading = element('div', undefined, 'detail-status');
  heading.append(badge(row));
  if (row.reason) heading.append(element('p', row.reason, 'secondary'));
  target.replaceChildren(heading, list);
  if (row.text) {
    const raw = element('details', undefined, 'alert-text');
    raw.append(element('summary', 'Original phone alert'), element('pre', row.text));
    target.append(raw);
  }
  const actions = element('div', undefined, 'dialog-actions');
  if (row.status === 'unassigned') {
    const button = element('button', 'Pair receiving account', 'btn primary');
    button.addEventListener('click', () => {
      $('payment-dialog').close();
      openSettings(row.phoneSerial);
    });
    actions.append(button);
  }
  if (row.status === 'needs-receipt' || (row.status === 'rejected' && !row.transactionId)) {
    const button = element('button', row.status === 'rejected' ? 'Correct receipt' : 'Complete receipt', 'btn primary');
    button.addEventListener('click', () => {
      $('payment-dialog').close();
      openReceipt(row);
    });
    actions.append(button);
  }
  if (['stored', 'ambiguous'].includes(row.status)) {
    const button = element('button', 'Check match again', 'btn');
    button.addEventListener('click', () => action(button, async () => {
      await api('rematch', row.id);
      $('payment-dialog').close();
      message('Match check requested.');
    }));
    actions.append(button);
  }
  if (actions.childNodes.length) target.append(actions);
  $('detail-title').textContent = 'Payment details';
  $('payment-dialog').showModal();
}

function detailList(fields) {
  const list = element('dl', undefined, 'details');
  for (const [label, value] of fields) list.append(element('dt', label), element('dd', value || '—'));
  return list;
}

function openWithdrawal(id) {
  const row = data.withdrawals.find(withdrawal => withdrawal.id === id);
  if (!row) return;
  const { label, color, note } = withdrawalState(row);
  const heading = element('div', undefined, 'detail-status');
  heading.append(element('span', label, `badge ${color}`));
  if (note) heading.append(element('p', note, 'secondary'));
  if (row.outcome === 'BLOCKED') {
    heading.append(element('p', 'No money was sent. To try again, choose Retry payout check in MyanFlix admin.', 'secondary'));
  }
  const body = element('div', undefined, 'withdrawal-detail');
  body.append(detailList([
    ['Txn ID', row.txCode], ['Last six', row.txCode?.slice(-6)],
    ['Paid from', [row.accountLabel, row.walletName].filter(Boolean).join(' · ')],
    ['Phone', row.phoneName ? `${row.phoneName} · ${row.phoneSerial}` : row.phoneSerial],
    ['Bank time', row.occurredAt && `${stamp(row.occurredAt)} Yangon`],
    ['Started', row.startedAt && `${stamp(row.startedAt)} Yangon`],
    ['Amount', amountOf(row)],
    ['Receiver', row.recipientName], ['Receiver account', row.phoneNumber],
  ]));
  if (row.hasReceipt) body.append(receiptPicture(row));
  $('payment-detail').replaceChildren(heading, body);
  $('detail-title').textContent = 'Withdrawal details';
  $('payment-dialog').showModal();
}

// The picture of a withdrawal's receipt. A click makes it larger, or small again.
function receiptPicture(row) {
  const button = element('button', undefined, 'receipt-picture');
  button.type = 'button';
  button.setAttribute('aria-pressed', 'false');
  button.addEventListener('click', () => {
    button.setAttribute('aria-pressed', button.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
  });
  const image = element('img');
  image.alt = `Receipt ${row.txCode}`;
  button.append(image);
  api('withdrawal-receipt', row.id).then(source => { image.src = source; }, () => {
    button.replaceWith(element('p', 'The picture is not on this computer. See it in MyanFlix admin.', 'secondary'));
  });
  return button;
}

function drawReceiptForm(values = {}, readOnly = false) {
  const form = element('form', undefined, 'receipt-form');
  form.id = 'receipt-form';
  const fields = [
    ['Full Txn ID', 'txCode', 'text', values.txCode, true],
    ['Amount in MMK', 'amount', 'number', values.amount, true],
    ['Bank date and time · Yangon', 'bankTime', 'datetime-local', localInput(values.occurredAt), true],
    ['Sender name', 'counterparty', 'text', values.counterparty, false],
    ['Sender account number', 'counterpartyAccount', 'tel', values.counterpartyAccount, false],
  ];
  for (const [title, name, type, value, required] of fields) {
    const label = element('label', title);
    const input = element('input');
    Object.assign(input, { type, name, value: value ?? '', required, readOnly });
    if (type === 'number') Object.assign(input, { min: '0.01', step: '0.01' });
    if (type === 'datetime-local') input.step = '1';
    label.append(input);
    form.append(label);
  }
  form.addEventListener('submit', event => event.preventDefault());
  $('receipt-fields').replaceChildren(form);
}

function openReceipt(row) {
  selectedPayment = row;
  receipt = undefined;
  $('receipt-image').hidden = true;
  $('receipt-image').removeAttribute('src');
  $('receipt-title').textContent = row ? 'Complete payment receipt' : 'Read phone receipt';
  $('receipt-note').textContent = !row
    ? 'Open one incoming KPay receipt on the phone, then choose Read receipt.'
    : row.wallet === 'wavepay'
      ? 'Open this payment in WavePay History on the phone, then enter its details below.'
      : 'Open the matching KPay receipt to read it from the phone, or enter the receipt details below.';
  $('receipt-fields').replaceChildren();
  if (row) drawReceiptForm(row);
  $('save-receipt').disabled = !row;
  $('receipt-phone').value = '';
  renderReceiptPhones();
  $('receipt-dialog').showModal();
}

function renderReceiptPhones() {
  const picker = $('receipt-phone');
  const options = pairedPhoneOptions(true);
  fillOptions(picker, options, 'Choose the phone with the receipt', picker.value || (options.length === 1 ? options[0][0] : ''));
  $('receipt-phone-label').hidden = Boolean(selectedPayment);
  const serial = selectedPayment?.phoneSerial ?? picker.value;
  const device = data.phones.find(item => item.serial === serial);
  $('read-receipt').hidden = selectedPayment?.wallet === 'wavepay';
  $('read-receipt').disabled = busyButtons.has($('read-receipt')) || device?.state !== 'device' ||
    device.pairing?.wallet !== 'kbzpay' || (Boolean(selectedPayment) && device.pairing.paymentAccountId !== selectedPayment.paymentAccountId);
}

function fillImportOptions() {
  const control = $('import-form').elements.phoneSerial;
  const options = pairedPhoneOptions();
  fillOptions(control, options, 'Choose the receiving account', control.value || (options.length === 1 ? options[0][0] : ''));
}

for (const close of document.querySelectorAll('[data-close]')) {
  close.addEventListener('click', () => close.closest('dialog').close());
}
for (const list of lists) {
  const on = (control, event, change) => control.addEventListener(event, () => { change(); render(); });
  const firstPage = () => { list.page = 0; };
  on($(`${list.id}-tab`), 'click', () => { shownList = list; });
  for (const button of $(`${list.id}-list`).querySelectorAll('[data-filter]')) {
    on(button, 'click', () => { list.filter = button.dataset.filter; firstPage(); });
  }
  on($(`${list.id}-search`), 'input', firstPage);
  on($(`${list.id}-account-filter`), 'change', firstPage);
  on($(`${list.id}-previous`), 'click', () => { list.page -= 1; });
  on($(`${list.id}-next`), 'click', () => { list.page += 1; });
}
$('settings').addEventListener('click', () => openSettings());
$('setup-button').addEventListener('click', () => openSettings());
$('manage-phones').addEventListener('click', () => openSettings());
for (const button of [$('open-bank-apps'), $('app-warning-open')]) {
  button.addEventListener('click', () => openBankApps(button));
}
$('settings-dialog').addEventListener('close', closePhoneName);
$('settings-dialog').addEventListener('close', closeAccountPin);
$('account-notes-dialog').addEventListener('close', () => {
  editingNotesAccount = undefined;
  $('account-notes-form').reset();
});
$('account-notes-form').addEventListener('submit', event => {
  event.preventDefault();
  const account = editingNotesAccount;
  if (!account) return;
  const field = event.currentTarget.elements.notes;
  const notes = field.value;
  void action(event.submitter, async () => {
    data = await api('save-account-note', { ...account, notes });
    if (editingNotesAccount === account && field.value === notes) {
      $('account-notes-dialog').close();
    }
    message('Account notes saved.');
  });
});
$('cancel-phone-name').addEventListener('click', closePhoneName);
$('cancel-account-pin').addEventListener('click', closeAccountPin);
$('account-pin-form').addEventListener('submit', event => {
  event.preventDefault();
  const { pin, upTo } = event.currentTarget.elements;
  changeAccountPin(event.submitter, pin.value, upTo.valueAsNumber);
});
$('remove-account-pin').addEventListener('click', event => changeAccountPin(event.currentTarget, null));
$('phone-name-form').addEventListener('submit', event => {
  event.preventDefault();
  const phoneSerial = editingPhone;
  const name = event.currentTarget.elements.phoneName.value;
  void action(event.submitter, async () => {
    data = await api('name-phone', { phoneSerial, name });
    if (editingPhone === phoneSerial) closePhoneName();
    message('Phone name saved.');
  });
});
$('refresh-accounts').addEventListener('click', refreshAccountOptions);
$('monitor-toggle').addEventListener('click', () => action($('monitor-toggle'), () => api('set-monitoring', !data.monitoring)));
$('sync-now').addEventListener('click', () => action($('sync-now'), () => api('sync-now')));
$('server-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(event.submitter, async () => {
    data = await api('connect-server', Object.fromEntries(new FormData(form)));
    form.elements.token.value = '';
    fillAccountOptions();
    message('Connected to MyanFlix.');
  });
});
$('pair-form').elements.phoneSerial.addEventListener('change', event => {
  const pairing = data.phones.find(device => device.serial === event.target.value)?.pairing;
  fillAccountOptions(pairing?.paymentAccountId ?? '');
});
$('pair-form').addEventListener('submit', event => {
  event.preventDefault();
  const { phoneSerial, account } = Object.fromEntries(new FormData(event.currentTarget));
  void action(event.submitter, async () => {
    data = await api('pair', { phoneSerial, paymentAccountId: account });
    const next = data.phones.find(device => device.state === 'device' && !device.pairing);
    if (next) renderSettingsPhones(next.serial);
    else $('settings-dialog').close();
    message('Phone paired to the receiving account.');
  });
});
$('capture').addEventListener('click', () => openReceipt());
$('receipt-phone').addEventListener('change', () => {
  receipt = undefined;
  $('receipt-fields').replaceChildren();
  $('receipt-image').hidden = true;
  $('receipt-image').removeAttribute('src');
  $('save-receipt').disabled = true;
  renderReceiptPhones();
});
$('read-receipt').addEventListener('click', () => action($('read-receipt'), async () => {
  const id = selectedPayment?.id;
  const phoneSerial = selectedPayment?.phoneSerial ?? $('receipt-phone').value;
  const result = await api('capture-receipt', { id, phoneSerial });
  if (!$('receipt-dialog').open || id !== selectedPayment?.id ||
      phoneSerial !== (selectedPayment?.phoneSerial ?? $('receipt-phone').value)) return;
  receipt = result;
  $('receipt-image').src = receipt.image;
  $('receipt-image').hidden = false;
  drawReceiptForm(receipt.fields, true);
  $('save-receipt').disabled = false;
}));
$('save-receipt').addEventListener('click', () => {
  const form = $('receipt-form');
  if (!form?.reportValidity()) return;
  void action($('save-receipt'), async () => {
    await api('save-receipt', { id: selectedPayment?.id, captureId: receipt?.id, ...Object.fromEntries(new FormData(form)) });
    $('receipt-dialog').close();
    message('Receipt saved to the payment queue.');
  });
});
$('import').addEventListener('click', () => {
  fillImportOptions();
  $('import-dialog').showModal();
});
$('import-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  void action(event.submitter, async () => {
    await api('add-receipts', { phoneSerial: form.elements.phoneSerial.value, text: form.elements.receipts.value });
    form.reset();
    $('import-dialog').close();
    message('Payments saved to the queue.');
  });
});
async function refresh() {
  try {
    data = await api('snapshot');
    render();
    if ($('settings-dialog').open && Date.now() - lastAccountRefresh >= 15_000) {
      void refreshAccountOptions();
    }
  } finally {
    setTimeout(refresh, 1500);
  }
}
void refresh();
