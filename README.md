# New Special Eyebrows & Beauty

Static website (`index.html`) plus a staff-only admin page (`admin.html`) for:

- **Appointments**: booking requests from the website are saved and their times show as taken in the calendar. Staff can accept, decline or cancel them, and customers are emailed if they left an email address.
- **Rewards program**: sign customers up with name, phone and an optional email. Each visit adds a **punch** (every N visits earns a reward) and **points** (per $ spent, redeemable for $ off).
- **Services & prices**: add, edit, reorder, hide or delete services. The website menu and booking form update automatically.
- **Check-in kiosk** (`kiosk.html`): a touch screen for a tablet at the front desk. Walk-ins pick their services, take the next free time (or a later one today) and enter their name and phone. Customers who booked ahead check in from a list. Afterwards everyone checks out there too: pay by card on a Square Terminal, or with cash. See [Front-desk kiosk](#front-desk-kiosk).
- **Shop** (`shop.html`): sell merchandise online with pickup at the salon or shipping, paid on Square's secure checkout page, plus products added to the bill at the kiosk. Products, options, stock, orders and discount codes are managed in admin → **Shop**. See [Shop](#shop).

Data is stored in **Firebase** (Firestore + Authentication). Until Firebase is configured, the public site shows the default menu from `js/services-data.js`.

## Files

| File | Purpose |
|---|---|
| `index.html` | Public site. Loads live services from Firestore and falls back to defaults if Firebase isn't set up |
| `admin.html`, `js/admin.js` | Staff admin: Appointments, Rewards, Services & Prices, Settings |
| `kiosk.html`, `js/kiosk.js` | Front-desk check-in / check-out kiosk for a tablet |
| `shop.html`, `js/shop.js` | The online shop: products, bag, checkout through Square |
| `js/admin-shop.js` | The admin **Shop** tab: orders, products and inventory, discount codes, shop settings |
| `js/shop-common.js` | Shop defaults and helpers shared by the shop, admin and kiosk, and the example products |
| `images/shop/` | Drawings used by the example products |
| `functions/` | Firebase Cloud Functions: kiosk card payments (`index.js`) and the shop (`shop.js`), both through Square |
| `storage.rules` | Firebase Storage rules for product photos |
| `js/firebase-config.js` | **Paste your Firebase web config here** |
| `js/email-config.js` | **Paste your email script URL here** (booking + accept/decline emails) |
| `email-script/` | Free email sender (Google Apps Script + Gmail): copy into script.google.com |
| `js/analytics.js` | Visitor analytics on the public site (where people land, what they click, every booking step, errors) |
| `js/admin-analytics.js` | The admin **Analytics** tab |
| `js/admin-calendar.js` | The **Calendar** view of Appointments (month / week / day) |
| `js/client-info.js` | IP address, approximate location and device details for visitor analytics and the admin login log |
| `js/services-data.js` | Default services (with durations), categories, reward rules, opening hours |
| `firestore.rules` | Security rules: **put your admin email(s) here** |
| `firebase.json` | Firebase CLI config (rules, hosting, emulators) |
| `css/tailwind.css` | Built Tailwind styles used by both pages (generated: don't edit by hand) |
| `tailwind.config.js`, `src/tailwind.css`, `package.json` | Tailwind source and settings (colors, fonts) for `css/tailwind.css` |
| `favicon.svg`, `favicon.ico`, `apple-touch-icon.png` | Browser tab and home-screen icons |

### Rebuilding the styles

The pages use a pre-built `css/tailwind.css` (not the Tailwind CDN). If you add or change Tailwind classes in
`index.html`, `admin.html` or `js/`, rebuild it (needs Node.js) and commit the result:

```bash
npm install
npm run build:css
```

While editing, `npm run watch:css` rebuilds automatically on every save.

### Making a launch video

[`/brag`](https://github.com/latent-spaces/brag) is installed in `.claude/skills/brag`. Open this repo in Claude Code and type
`/brag` to get a short video about the site, with music and a caption, in `brag-output/`. It needs Node.js 22+ and FFmpeg.
To update it, run `npx skills update brag`. None of this is published with the website.

## One-time setup

1. **Create a project** at <https://console.firebase.google.com> (Analytics is optional).
2. **Firestore**: open *Build → Firestore Database → Create database* and start in **production mode**.
3. **Authentication**: open *Build → Authentication → Get started* and enable **Email/Password**.
   Then on the *Users* tab, choose **Add user** and enter the email and password staff will use to sign in.
   (No public sign-up exists, so only accounts you create here can log in.)
4. **Web config**: open *Project settings → General → Your apps* and add a **Web app** (`</>`).
   Copy the `firebaseConfig` values into `js/firebase-config.js`.
5. **Super admin**: the login `admin@eyebrows.com` is the super admin: it sees every section and is the only one who can give other staff access (**Team** tab).
   To use a different email, change it in **both** `firestore.rules` (`isSuper()`) and `js/admin.js` (`SUPER_ADMIN`).
6. **Deploy the rules** using either option:
   - Console: open <https://console.firebase.google.com/project/new-special-eyebrows/firestore/rules>
     (or *Build → Firestore Database → **Rules** tab*). Select everything in the editor, delete it, paste the **whole** contents of `firestore.rules`, and click **Publish**.
     Rules take up to a minute to apply. Do this again whenever `firestore.rules` changes.
   - CLI:
     ```bash
     npm i -g firebase-tools
     ```
     ```bash
     firebase login
     ```
     ```bash
     firebase deploy --only firestore:rules --project YOUR_PROJECT_ID
     ```
7. **Authorized domains**: if the site is hosted somewhere other than Firebase Hosting, add that domain under
   *Authentication → Settings → Authorized domains*.
8. Open `admin.html`, sign in, go to **Services & Prices** and click **Load default services**.
9. **Emails**: free, sent from your Gmail. See [Emails](#emails-free-via-gmail) below.

## Emails (free, via Gmail)

Emails are sent by a small Google Apps Script that runs under your Google account. It's free, with no card needed.
A regular Gmail account can send about **100 emails a day**; Google Workspace accounts can send about 1,500.

| When | Who gets it |
|---|---|
| A customer requests a booking | You (with all the details), plus a "request received" email to the customer if they gave an email |
| You accept, decline or cancel | The customer, if they gave an email (with your reason, if you typed one) |

The website only sends the booking's ID. The script looks the booking up in Firebase itself and sends each email only once, so nobody can use it to send their own messages.

**Setup (about 5 minutes):**
1. Sign in to <https://script.google.com> with **the same Google account that owns the Firebase project** and click **New project**.
2. Replace the contents of `Code.gs` with `email-script/Code.gs` from this repo.
   At the top, `OWNER_EMAILS` is the fallback list of inboxes that receive new requests. You can change who gets them anytime in **admin → Settings → Bookings → Notification emails** without touching the script. Optionally set `ADMIN_URL`.
3. Click ⚙ **Project Settings** and tick **Show "appsscript.json" manifest file in editor**.
   Then back in the editor, replace `appsscript.json` with `email-script/appsscript.json`.
4. Select the `testSetup` function and click **▶ Run**. Allow the permissions it asks for: Gmail sending, external requests and Firestore.
   The log should say `Firestore access: OK`.
5. Click **Deploy → New deployment**. Pick type **Web app**, with *Execute as*: **Me** and *Who has access*: **Anyone**. Click **Deploy**, then copy the **Web app URL**.
6. Paste that URL into `js/email-config.js` (`EMAIL_SCRIPT_URL`) and publish the site.

If you later edit `Code.gs`, use **Deploy → Manage deployments → Edit → Version: New version**. That keeps the same URL.

Without the script URL, bookings are still saved and shown in admin, but no emails are sent. Use the Call/Text links instead.

## Using the admin page

Go to `/admin.html` (there's no link to it on the public site).

- **Appointments** (opens first; the badge, and the browser tab title, show how many requests are waiting)
  - **At a glance**: today's bookings and who's next, requests waiting (and how long the oldest has waited), confirmed appointments in the next 7 days and their expected takings. Tap a card to jump to that list.
  - **List / Calendar**: switch views with the toggle at the top. It opens in **Calendar** until you switch; your choice is remembered.
    - **Calendar** has **Month**, **Week** (Mon–Sat) and **Day** views. Pending requests have a dashed gold outline; accepted ones are pink; past ones are grey. Tick *Show declined & cancelled* to include those.
    - Click a booking to see its details and Accept / Decline / Cancel it without leaving the calendar. Click a day header (week) or a date (month) to open that day.
    - Click an empty time to add an appointment there.
  - **New appointment**: for phone calls and walk-ins. Enter the name, phone, optional email, services, date and start time; only times with room left are offered.
    It's saved as **accepted**, blocks its time on the website straight away, and is marked *Staff* in the list. If an email is entered, tick *Email confirmation* to send the customer the usual "confirmed" email.
    Typing in the name, phone or email suggests existing customers (anyone who has booked before, plus rewards members, one entry
    per phone number); pick one (click, or arrow keys + Enter) to fill in all three.
  - **Search** (list view) finds appointments by name, phone or email.
  - A customer who isn't in rewards yet has an **Add to rewards** button that opens the sign-up form already filled in.
  - **Pending**: new requests. **Accept** confirms the booking. **Decline** asks for an optional reason and frees the time.
  - **Upcoming** / **Past**: accepted appointments. Upcoming ones can be **cancelled**, which frees the time.
  - **Declined**: declined and cancelled requests, with the reason.
  - Each card has Call / Text / Email links. If the phone number belongs to a rewards member, a tag opens their rewards card.
- **What customers see after booking**: a confirmation screen with their date, time, services, total and a short reference number, what happens next, buttons to add it to Google Calendar or Apple / Outlook (.ics, with a 2-hour reminder), directions and the phone number.
- **How times are blocked**
  - **Settings → Website → Store hours** sets the opening and closing time for each day (or marks it closed). It's saved in Firestore (`settings/hours`) and used for the **Hours** section of the website, the booking calendar (closed days can't be picked) and the admin calendar.
  - The website offers 30-minute start times from opening; a booking has to finish by closing. Until store hours are saved, the defaults in `js/services-data.js` are used (Mon–Sat 11:00 AM – 7:00 PM, Sunday closed, from the Google Maps listing).
  - Changing the hours doesn't move or cancel bookings already made; they still show in the admin calendar.
  - An accepted booking blocks enough 30-minute slots to cover the total duration of its services. For example, a 60-min Luxe Facial at 10:00 blocks 10:00 and 10:30.
  - Only **accepted** bookings block their time. A website request doesn't, until you **Accept** it (several people can request the same time;
    the first one you accept gets it, and accepting another for a full time tells you to decline it or call them).
    Bookings made in admin or at the kiosk are accepted straight away. **Declined and cancelled** ones release their time.
  - The website's times update live, so a time taken in admin or at the kiosk disappears while customers are looking.
  - **Settings → Bookings → Booking capacity** sets how many customers you can take at the same time. A time is unavailable once that many bookings overlap it.
  - If a time fills up while someone is booking it, they're asked to choose another time.
- **Settings → Website → Reviews**: the reviews in the **Voices of the Atelier** carousel on the website (arrows, dots, swipe, and a
  gentle auto-advance that pauses while someone is reading). **Add review** to paste one in from your Google listing (name, stars, label
  such as *Google review*, text); only add real reviews. Up to 10 show on the website: drag one by its handle (or use the arrows) to set
  the order, the eye shows or hides it, and the pencil and bin edit or delete it. Changes are live straight away. With no reviews saved
  (or none shown), the website shows the 3 built-in Google reviews; **Start with those 3 reviews** copies them into the list. Saved in
  Firestore (`reviews`); visitors can read only the shown ones.
- **Settings → Website → Social media**: add up to 5 links (Instagram, Facebook, TikTok, YouTube, X, Threads, Pinterest, Snapchat, WhatsApp, Google reviews, Yelp or any other web address). Paste a link and the platform is picked for you; use the arrows to set the order. They're saved in Firestore (`settings/social`) and shown as icons in the **Contact** section and the footer of the website. With no links saved, both spots stay hidden.

- **Rewards**
  - **New**: sign up a member (name, phone, optional email). The phone number is the unique ID, so duplicates are blocked.
  - Search by phone digits, name or email.
  - **Record a visit**: tap the services performed to fill in the amount, or type it, then click **Record visit**.
    This adds one punch and `amount × points-per-$` points. Each full punch card adds one "reward ready".
  - **Redeem** a punch-card reward or redeem points. **Adjust** adds or removes points manually, with a reason.
  - Every action is saved in the member's *Recent activity*.
- **Services & Prices**: edit a row (name, category, price, **duration**) and click **Save changes**. Use the **Live** checkbox to hide or show a service, the arrows to reorder, and the bin icon to delete.
  Luxe Facial, Brow Tint and Basic Henna have their own cards on the website. Any new service outside Threading appears under **More Services**.
- **Analytics**: what visitors do on the website (Today / 7 / 30 / 90 days).
  - **Booking funnel**: how many visitors open booking, choose services, pick a time, enter details, send, and get a saved booking, with the drop-off at each step.
  - **Where people get stuck**: tapping Continue before a step is complete (and what was missing), days with no times left, a time taken by someone else, slow steps (2+ minutes), closing the form part-way, and "rage clicks" (tapping something over and over).
  - **Errors**: problems in visitors' browsers (script errors, failed saves, images that didn't load).
  - **Booking attempts**: every booked, failed and given-up booking. Click one to see that visitor's full path, step by step with timings.
  - Where visitors come from (Google, Facebook, direct, `utm_source` links), sections reached, clicks (Call, Map, Book…), devices, landing page and busiest hours.
  - Click any problem, source or number to list just those visits. No names, phones or emails are stored in analytics.
  - Each visit also records the visitor's **IP address, approximate location** (city, region, country, internet provider) and **device details** (browser, OS, phone model where available, screen, language, time zone). Open a visit and expand **Visitor details** to see them. The IP lookup goes through [ipapi.co](https://ipapi.co) (free up to ~1,000 lookups a day), with [ipify](https://www.ipify.org) as a fallback that gives the IP only. Ad blockers sometimes block these lookups, so some visits have no IP.
  - Your own visits aren't counted: once you sign in to admin in a browser, that browser is ignored. **Delete visits older than 90 days** keeps the database small.
- **Team** (super admin only): add staff accounts and choose which sections each one sees: Appointments, Rewards, Services & Prices, Analytics, Settings. **Kiosk** is for the front-desk tablet's login (see [Front-desk kiosk](#front-desk-kiosk)), not an admin section.
  - **Add a staff account**: enter their email and a password to create their login (or leave the password empty if the login already exists), pick sections, and click **Add account**.
  - Tap a section on an account to turn it on or off. It changes on their screen right away, and the database rules enforce it too, so hidden sections can't be reached another way.
  - **Reset password** emails them a link to choose a new password. **Remove** takes away all access.
  - A login with no sections can sign in but sees only a "No access yet" message.
  - **Login activity**: every sign-in attempt on the admin page (successful or failed, with the reason) and every password-reset request, with the IP address, approximate location and device. **Failed only** filters the list, and the count of failed attempts in the last 24 hours shows at the top. Tap an entry for full details. **Delete entries older than 90 days** clears old ones.
  - Anyone can add a *failed* entry (the person trying isn't signed in yet), so treat the list as a guide, not proof. A *successful* sign-in can only be recorded by that account itself.
- **Settings → Kiosk → Kiosk tips**: up to 4 tip percentages for kiosk card checkout (e.g. 5%, 10%, 15%, 20%) and which one is already selected
  (or *No tip*), and whether the kiosk shows a **No tip** button (when it's hidden, pick one of the tips as the default). Customers can
  always tap *Other* and type a percentage (0–100%). Saved in Firestore (`settings/tips`).
- **Settings** is split into four groups (the switcher at the top remembers the last one you opened); each card shows what's live now and has its own **Save**:
  - **Website**: store hours and social media links.
  - **Bookings**: booking capacity and **notification emails** (who gets new booking requests; empty = the list in the email script).
  - **Kiosk**: kiosk tips.
  - **Rewards**: punch-card size and reward, points per $1, and points needed to redeem with their $ value.

> **Updating from an earlier version?** Re-publish `firestore.rules`, because it now includes rules for `appointments`, `slots`, `visits` (analytics, now with IP/location/device fields), `logins` (login activity), `private` (notification emails), `reviews` and the front-desk kiosk. Also open **Services & Prices** and set a duration for each service (services without one count as 30 min).

## Front-desk kiosk

`kiosk.html` turns a tablet at the front desk into a self check-in screen (same idea as the Everest Momo ordering kiosk, but
everything runs on this site's own Firebase project). The welcome screen has **Touch to check in** and **Touch to check out**.

**Check in** asks *Did you book ahead?*
- **I have a booking** (booked online or by phone): a live list of today's bookings, accepted ones and requests still pending
  (*Request* tag), with first name + last initial, reference, services and time. Tapping a name checks them in: admin shows an
  **Arrived** tag and a pop-up.
- **I'm a walk-in**:
  1. Tap the services (live menu and prices from **Services & Prices**).
  2. **Next available** time today, or any later time that still fits before closing. Times follow **Store hours** and
     **Booking capacity**, exactly like the website, and update live: a time taken on the website or in admin disappears at once.
  3. **Name and phone**, optionally ticking **Join our rewards**, then **Book it**. The customer sees their time, services and total.
     Kiosk bookings are saved **accepted** (the customer is already here), block their time straight away and show a **Kiosk** tag in
     Appointments. With *Join our rewards* ticked, a new phone number becomes a rewards member (same as admin → Rewards → New; history
     says *Joined at the kiosk*). If the number already belongs to a member with a different name, the kiosk asks whether to update
     the name, showing only the existing name's initials; a change is logged in the member's history.

The kiosk only offers today's times and sends no emails.

**Check out**: a live list of today's customers who haven't paid yet (pending requests included), with first name and last initial
(e.g. *Priya S.*), reference number (shown on their check-in screen), services, when they checked in (or *Not checked in yet*) and
their appointment time. Phone numbers never appear; paid bookings drop off. Tapping a name shows the services at current prices and
the tip buttons (your choices from **Settings → Kiosk → Kiosk tips**, *No tip* if shown, or *Other*). Then:
- **Pay by card**: the total goes to the **Square Terminal** at the desk and they tap their card (the same Terminal flow as the
  Everest Momo kiosk). The booking shows **Paid $X + $Y tip card** in admin once Square confirms it.
- **Pay with cash**: the kiosk asks them to hand the amount to the front desk and tap **I've paid**; it's recorded as paid straight
  away. Admin shows **Paid $X cash** and a pop-up asking you to check you have it.
- If a service on the booking has since been removed or hidden, the kiosk can't price it and sends them to the front desk instead
  (the booking shows **Ready to pay** in admin).

Paying for a pending request accepts it. When the phone number belongs to a rewards member, the visit is recorded automatically
(one punch, points on the services amount, not the tip; history says *Kiosk checkout*) and the paid screen shows the points earned
or the reward unlocked.

The kiosk login can read only today's pending and accepted bookings (not other days or rewards members) and can only stamp one as
*arrived* or *ready to pay*. Only the server can mark a booking paid, record a rewards visit, or create or rename a member.

### Square card payments (setup)

Payments run in Firebase Cloud Functions (`functions/`), which keep the Square access token off the tablet. Prices are taken from
**Services & Prices** on the server, never from the tablet. Cloud Functions need the Firebase **Blaze** (pay-as-you-go) plan.

1. In the [Square Developer Console](https://developer.squareup.com/apps), create an app and note its **access token** and **Location ID**
   (Sandbox first, then Production). Pair the Square Terminal and note its **device ID**. In Sandbox, Square's test Terminal
   `9fa747a2-25ff-48ee-b078-04381f7c828f` approves payments under $25 by itself.
2. Copy `functions/.env.example` to `functions/.env` and fill in `SQUARE_ENVIRONMENT`, `SQUARE_LOCATION_ID` and `SQUARE_TERMINAL_DEVICE_ID`.
3. Store the token as a secret, then deploy:
   ```bash
   firebase functions:secrets:set SQUARE_ACCESS_TOKEN
   ```
   ```bash
   cd functions && npm install && cd .. && firebase deploy --only functions,storage
   ```
4. Until Square is set up, **Pay by card** says card payments aren't set up; **Pay with cash** still works.

There's no tax line (salon services aren't taxed here). Tips are chosen on the kiosk, so the Terminal's own tip screen is off:
the tablet sends only the percentage, and the server works out the tip and adds it to the Square order as a *Tip (15%)* charge. Square's own logs and the Firebase
console (*Functions → Logs*) show every payment and any Square error.

**Setup (once per tablet):**
1. Re-publish `firestore.rules` (it adds the kiosk rules).
2. In admin → **Team**, add a login for the tablet (e.g. `kiosk@yourdomain.com` with a password) and turn on **Kiosk** only.
   The kiosk login can add today's check-ins and nothing else: it can't see appointments, rewards members or any admin section.
3. On the tablet, open `/kiosk.html`, sign in with that login and tap **Start kiosk**. It stays signed in.
4. Lock the tablet to the page: iPad **Guided Access** (Settings → Accessibility), Android **App pinning**, or add it to the home screen first so it opens full-screen.

**On the tablet:**
- If nobody touches the screen for 90 seconds it asks "Need more time?", then clears the check-in. The confirmation screen returns to the start after 20 seconds.
- Changes to services, prices and hours are picked up between customers.
- **Staff menu:** tap the four corners in turn (top left, top right, bottom right, bottom left), then enter the kiosk password to sign out. **Reload** refreshes the page.
- To test with the emulator: `http://localhost:5500/kiosk.html?emulator`. In the emulator no Square calls are made: **Pay with card**
  shows a **simulated card reader** with *Decline*, *Approve + $5 tip* and *Approve* buttons.

## Shop

`shop.html` (linked as **Shop** in the website's menu and footer) sells merchandise: product cards with *Sold out* and badges such as
*Made in Nepal*, a product window with photos and options (e.g. size or shade), and a bag that remembers what's in it on this device.

- **Getting it**: **Pick up** at the salon (free) or **Ship** (a flat fee per order, free from an amount you choose). Set in
  admin → Shop → **Settings**, along with pickup instructions.
- **Discount codes**: typed in the bag. Percent or $ off, with an optional minimum subtotal, last day and use limit (admin → Shop → **Discounts**).
- **Checkout**: name, email, phone (and address when shipping), then **Pay securely**: the customer pays on Square's own page and
  comes back to an order confirmation (*Order NS-XXXXX*). The server re-prices everything from the database, so prices, stock and
  codes can't be changed in the browser. Only after Square confirms the payment is the order marked paid, the stock taken off and
  the code counted.
- **Show or hide the shop**: admin → Shop → Settings → **Show the shop on the website** (the Shop page shows "closed" and its links
  disappear) and **Sell products at the kiosk**. The server refuses orders from whichever is turned off.

**Admin → Shop** (a new section in **Team**, so you choose who sees it; a badge on the tab counts paid orders waiting):
- **Orders**: *To prepare* (paid), *Ready & shipped*, *Completed*, *Awaiting payment* and *Cancelled*, with search. Move an order along with
  **Ready for pickup** → **Picked up**, or **Mark shipped** (with a tracking number) → **Delivered**. Call / Text / Email links are on each order
  (no emails are sent automatically). **Cancel order** puts paid items back into stock; refund the payment in your Square Dashboard.
  **Check payment** asks Square again about a checkout that hasn't come back. A pop-up shows each new paid order.
- **Products**: add, edit, reorder, put on or take off sale, delete. Each product has a name, category, optional badge, description,
  up to 8 photos (shrunk before uploading; the first is the main one) and one or more options, each with its own price and stock
  (leave stock empty to not track it). **Start with example products** adds 8 examples (earrings, rings and a bracelet, 4 made in
  Nepal) with drawings for photos, to edit or delete.
- **Inventory** (the box icon on a product; works on a phone): per option, **Add to stock**, **Remove** (damaged, lost), **Mark sold**
  (an in-studio sale, cash or card, saved as a completed order so sales add up) and **Set count** after a stocktake. **Recent changes**
  lists every stock change, including online, kiosk and cancelled orders, with who did it.

**At the kiosk**: on the bill, **Add products** opens the products on sale; they're added without a tip (the tip is on services),
taken off stock when paid, saved as an in-store order, and count toward rewards points.

**Setup**: publish `firestore.rules` and `storage.rules`, turn on **Firebase Storage** in the console (product photos), give staff the
**Shop** section in Team, and deploy the functions. Online payments use the same Square account as the kiosk (`SQUARE_ACCESS_TOKEN`,
`SQUARE_LOCATION_ID`; no Terminal needed). After paying, Square sends customers back to `https://www.newspecialeyebrows.com/shop.html` (or
`newspecialeyebrows.com` / the Firebase addresses, whichever they shopped on); to use another address, set `SHOP_ORIGINS` in `functions/.env`. No sales tax is added.
In the emulator, checkout shows a **simulated Square page** with *Pay* and *Decline* instead.

## Privacy

IP addresses and device details count as personal data in many places (e.g. GDPR in the EU/UK, CCPA in California). If you keep this logging on, mention it in a privacy notice on the website (what's collected, why, and how long it's kept). The 90-day delete buttons in **Analytics** and **Team → Login activity** help with that.

## Local testing with the emulator (optional)

```bash
cd functions && npm install && cd ..
```
```bash
firebase emulators:start --only firestore,auth,functions,storage --project new-special-eyebrows
```
```bash
python3 -m http.server 5500
```
Open `http://localhost:5500/admin.html?emulator`. The `?emulator` flag connects to the local emulators instead of the live project.
Create a test user in the emulator with the email listed in `firestore.rules`.
