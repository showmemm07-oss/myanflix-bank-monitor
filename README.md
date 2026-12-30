# MyanFlix Bank Monitor

The Electron app reads incoming KBZPay and WavePay payment alerts from Samsung phones over USB and submits complete receipts to MyanFlix Bank Match. It can also open the bank app on every connected phone. It prepares withdrawals too, on a phone with the same bank app as the customer’s account.

## Start on this Mac

Double-click **Start Bank Monitor.command**, or run these commands in this folder.

```sh
npm ci
npm run start:local
```

The local launcher reads the Bank Monitor token from the adjacent backend's `.env`. On another workstation, run `npm start` and enter the MyanFlix API address and monitor token in **Settings**. The backend uses `BANK_EVENTS_TOKEN` and binds it to one desktop. A super admin can reset an old pairing under **Bank monitor** in the admin dashboard.

## Connect the Samsung phones

1. Sign in to the intended bank account on each phone. One phone holds one account, KBZPay or WavePay. Enable USB debugging, connect each phone using a USB data cable, and accept the debugging prompt. The desktop uses Android Platform Tools on the computer.
2. In **Manage phones**, select the **USB phone** and its **Receiving account**, then choose **Pair connected phone**. Repeat for each phone. The list shows the active KBZPay and WavePay accounts from MyanFlix admin. Pairing a phone to another account replaces its earlier one. Alerts wait in the queue until their source phone is paired.
3. Keep KPay payment notifications enabled and leave each phone unlocked and signed in. Bank Monitor opens KPay **History**, checks each receipt, and queues its screenshot for MyanFlix. Each phone processes its own receipts one at a time. The dashboard shows when a phone is waiting on a screen or receipt.
4. Bank Monitor automatically checks each paired KBZPay phone on connection and every four minutes while monitoring is active. It opens History from KPay Home and taps a clear spot there, or sends a wake signal if the display is asleep. Use a screen timeout longer than four minutes to keep the screen on between taps. Unlock the phone if Android shows the lock screen.

## Open the bank apps

- **Open all bank apps** opens the right bank app on every connected and paired phone. The button on a phone's card opens only that phone. An app that is already in front stays as it is, and one in the background returns to the page where it was left.
- Bank Monitor only opens the app. It never signs in, and it opens nothing on a phone while a withdrawal is using it.
- While monitoring is active, a warning names each connected phone whose bank account is not open yet and says why: the app is closed, KBZPay needs a sign-in, the phone is locked, or the app is not installed.
- WavePay shows all its pages under one name, so Bank Monitor reads the page itself to see whether WavePay is ready. It does that with every payment and every four minutes.

## WavePay phones

- Keep WavePay in **English**, signed in and on its **Home** page, with its notifications on. Bank Monitor knows WavePay's own words in English only.
- A **Money Received** alert gives the amount, the sender's number and the full Transaction ID. Bank Monitor then opens **History**, opens that payment, checks that its page shows the same ID and amount, saves a picture and returns to Home. This takes a few seconds.
- To be that fast, Bank Monitor reads these pages with a small program of its own, `app/page-reader.jar`. It copies the program to the phone’s temporary folder and runs it only while it reads payments. The program is not installed. It gives the text on the screen to Bank Monitor over the USB cable, and does nothing else. It runs on the phone, so it is the same with a Mac and with a Windows computer.
- When the program does not work on a phone, Bank Monitor uses Android’s own reader for two minutes and then tries again. Everything stays the same, but a payment takes about 15 seconds. The phone’s card then says **Checking WavePay History slowly**. Withdrawals always use Android’s own reader.
- Android keeps at most 50 alerts of one app, adverts included, and drops the ones after that. So Bank Monitor also reads **History** by itself: when the phone connects, with every payment, and every ten minutes. A payment that never had an alert is read there too. Its details then show **WavePay History** as their source.
- From 40 alerts on, the phone’s card asks in orange to clear them on the phone. This is safe: Bank Monitor keeps its own list. The card also says when the last payment came without an alert. Until that is solved, Bank Monitor reads History every two minutes.
- When many payments come in together, they are read one by one, the newest first. A payment that waits longer than three minutes is sent without its picture, and the picture follows.
- History is read back to where it was read before, and at most for one day. What came in before the account was paired here for the first time is not sent to MyanFlix.
- To read payments it presses History, a received payment, Back and an empty spot on Home, and nothing else. On any other page, for example while someone sends money, it waits and says so on the phone's card.
- When a payment's page cannot be opened within a minute, for example because the phone is locked, the payment is sent with what the alert says. MyanFlix then shows it for review, and the picture follows once the phone is ready.
- When the page shows another amount or a status other than SUCCESS, the payment is not sent. It waits under **Needs attention** for a person.

## WavePay withdrawals

- In MyanFlix admin, choose **Prepare payout** on a WavePay withdrawal and pick the paying account. Bank Monitor opens **Send Money** on that phone, fills in the number, the amount and the note, and goes on to the PIN page. This takes about a minute.
- Before the PIN it compares WavePay’s last page with the request: the name, the number, the amount, the note, an active account and no fee. When something differs it goes back to Home, nothing is paid, and the admin shows the reason.
- **Without a saved PIN, a person types it on the phone.** The phone’s card then says so in orange. To stop here, go back to Home without typing it. About two minutes later the admin asks staff to check the payout.
- **With a saved PIN, Bank Monitor types it.** Add it with **PIN not saved · Add** on the phone’s card, together with the highest amount that may be paid without a person. Above that amount a person still types the PIN. Leave the phone alone while Bank Monitor pays.
- The PIN is kept encrypted on this computer. It is never sent to MyanFlix and never shown. Bank Monitor types it on WavePay’s own PIN page only, right after the check above.
- A saved PIN is typed once. When WavePay does not show **Successful** after it, Bank Monitor stops using it, so that WavePay does not lock the account. The card asks for a person: check the phone, finish or cancel the payment there, and add the PIN again.
- After the PIN, Bank Monitor saves a picture of WavePay’s **Successful** page, goes back to Home, and MyanFlix approves the withdrawal. When someone has already left that page, it finds the payment in History.
- WavePay sends whole kyats only. Payments that come in during a payout are read after it.

## The list of withdrawals

- **Withdrawals**, beside **Incoming payments**, lists every withdrawal that a phone here has worked on, for KBZPay and WavePay: the bank time and Txn ID, the paying account, the receiver, the amount and the status. A withdrawal that is tried again keeps its one line.
- The status is **In progress**, **Needs a person** (for example to type the PIN), **Approved**, **Not sent** with the reason, or **Closed** when staff ended it in MyanFlix admin. For **Not sent** no money has left the account. The number on a tab tells how many of its lines need attention.
- **View** opens the details with the picture of the receipt. Click the picture to make it larger.
- The list and its pictures are kept on this computer. MyanFlix admin has all withdrawals, also the ones that staff paid by hand.

## Payments

- Each incoming alert has its own row with its receiving account. Use the receiving-account filter above the table to see one account's payments. The queue survives server outages and app restarts.
- A complete alert needs the full Txn ID, amount, and bank receipt time. It is sent automatically to MyanFlix, which checks the last six against pending deposits on the paired account. If a receipt is incomplete, use **Needs attention → Complete receipt**. Open the relevant receipt on the phone and use **Read receipt**, or enter its values.
- With **Paste receipts**, choose the receiving account, then paste one or more incoming receipts separated by a blank line. Use one Txn ID per receipt and the format `YYYY-MM-DD HH:MM:SS` for Yangon bank time.
- The **Bank Match** column in MyanFlix admin shows the latest match. Bank Monitor refreshes stored payments automatically, including deposits submitted after the transfer. Sender details found on a matching receipt prefill **User Deposit Account** when an admin edits it following approval.
- Android can hide notification contents or remove an alert before the desktop reads it. For KBZPay, check the transaction history for those payments and for payments that arrived while the USB cable was disconnected. For WavePay, Bank Monitor does that by itself.

The source of `app/page-reader.jar` is `tools/page-reader/PageReader.java`. After a change there, run `npm run build:reader` with `JAVA_HOME` and `ANDROID_HOME` set.

Run `npm test` for notification parsing, queue, tap and bank app checks, and `npm run test:ui` for the Electron flows with simulated USB phones and a test API.
