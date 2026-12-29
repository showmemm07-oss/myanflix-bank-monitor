const { KPAY } = require('./notifications.cjs');

// The bank apps Bank Monitor knows. Each phone holds one account, in one app.
const KBZPAY = {
  id: 'kbzpay',
  name: 'KBZPay',
  packageName: KPAY,
  accountType: /^(?:kbz\s*pay|k\s*pay)$/i,
  // Pages KBZPay only shows after sign-in. Anywhere else (sign-in, adverts,
  // settings) a person has to bring the phone back before receipts can be read.
  signedInPages: [
    '.MainActivityNew',
    '.RecordActivity',
    '.HistoryDetailActivity',
    '.TransferActivity',
    '.TransferScanActivity',
    '.CheckOutActivity',
    '.PaymentResultSaveReceiptActivity',
    '.ChatActivity',
  ],
};

const WAVEPAY = {
  id: 'wavepay',
  name: 'WavePay',
  packageName: 'mm.com.wavemoney.wavepay',
  accountType: /^wave(?:\s*(?:pay|money))?$/i,
  // WavePay shows Home, History and a payment's details in one and the same
  // Android page, so the page name tells that it is open, not that it is
  // signed in.
  signedInPages: undefined,
};

const WALLETS = { [KBZPAY.id]: KBZPAY, [WAVEPAY.id]: WAVEPAY };

function walletOf(accountType) {
  const type = String(accountType ?? '').trim();
  return Object.values(WALLETS).find(wallet => wallet.accountType.test(type));
}

module.exports = { KBZPAY, WAVEPAY, WALLETS, walletOf };
