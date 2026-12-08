# New Special Eyebrows & Beauty

Static website (`index.html`) plus a staff-only admin page (`admin.html`) for:

- **Appointments**: booking requests from the website are saved and their times show as taken in the calendar. Staff can accept, decline or cancel them, and customers are emailed if they left an email address.
- **Rewards program**: sign customers up with name, phone and an optional email. Each visit adds a **punch** (every N visits earns a reward) and **points** (per $ spent, redeemable for $ off).
- **Services & prices**: add, edit, reorder, hide or delete services. The website menu and booking form update automatically.

Data is stored in **Firebase** (Firestore + Authentication). Until Firebase is configured, the public site shows the default menu from `js/services-data.js`.

## Files

| File | Purpose |
|---|---|
| `index.html` | Public site. Loads live services from Firestore and falls back to defaults if Firebase isn't set up |
| `admin.html`, `js/admin.js` | Staff admin: Appointments, Rewards, Services & Prices, Settings |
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
   At the top, `OWNER_EMAILS` is the fallback list of inboxes that receive new requests. You can change who gets them anytime in **admin → Settings → Notifications** without touching the script. Optionally set `ADMIN_URL`.
3. Click ⚙ **Project Settings** and tick **Show "appsscript.json" manifest file in editor**.
   Then back in the editor, replace `appsscript.json` with `email-script/appsscript.json`.
4. Select the `testSetup` function and click **▶ Run**. Allow the permissions it asks for: Gmail sending, external requests and Firestore.
   The log should say `Firestore access: OK`.
5. Click **Deploy → New deployment**. Pick type **Web app**, with *Execute as*: **Me** and *Who has access*: **Anyone**. Click **Deploy**, then copy the **Web app URL**.
6. Paste that URL into `js/email-config.js` (`EMAIL_SCRIPT_URL`) and publish the site.

If you later edit `Code.gs`, use **Deploy → Manage deployments → Edit → Version: New version**. That keeps the same URL.

Without the script URL, bookings are still saved and shown in admin, but no emails are sent. Use the Call/Text links instead.

## Using the admin page

The **Staff Login** link is in the site footer, or go to `/admin.html`.

- **Appointments** (opens first; the badge, and the browser tab title, show how many requests are waiting)
  - **At a glance**: today's bookings and who's next, requests waiting (and how long the oldest has waited), confirmed appointments in the next 7 days and their expected takings. Tap a card to jump to that list.
  - **List / Calendar**: switch views with the toggle at the top (your choice is remembered).
    - **Calendar** has **Month**, **Week** (Mon–Sat) and **Day** views. Pending requests have a dashed gold outline; accepted ones are pink; past ones are grey. Tick *Show declined & cancelled* to include those.
    - Click a booking to see its details and Accept / Decline / Cancel it without leaving the calendar. Click a day header (week) or a date (month) to open that day.
    - Click an empty time to add an appointment there.
  - **New appointment**: for phone calls and walk-ins. Enter the name, phone, optional email, services, date and start time; only times with room left are offered.
    It's saved as **accepted**, blocks its time on the website straight away, and is marked *Staff* in the list. If an email is entered, tick *Email confirmation* to send the customer the usual "confirmed" email.
    Typing a rewards member's phone number fills in their name and email.
  - **Search** (list view) finds appointments by name, phone or email.
  - A customer who isn't in rewards yet has an **Add to rewards** button that opens the sign-up form already filled in.
  - **Pending**: new requests. **Accept** confirms the booking. **Decline** asks for an optional reason and frees the time.
  - **Upcoming** / **Past**: accepted appointments. Upcoming ones can be **cancelled**, which frees the time.
  - **Declined**: declined and cancelled requests, with the reason.
  - Each card has Call / Text / Email links. If the phone number belongs to a rewards member, a tag opens their rewards card.
- **What customers see after booking**: a confirmation screen with their date, time, services, total and a short reference number, what happens next, buttons to add it to Google Calendar or Apple / Outlook (.ics, with a 2-hour reminder), directions and the phone number.
- **How times are blocked**
  - **Settings → Store hours** sets the opening and closing time for each day (or marks it closed). It's saved in Firestore (`settings/hours`) and used for the **Hours** section of the website, the booking calendar (closed days can't be picked) and the admin calendar.
  - The website offers 30-minute start times from opening; a booking has to finish by closing. Until store hours are saved, the defaults in `js/services-data.js` are used (Mon–Sat 11:00 AM – 7:00 PM, Sunday closed, from the Google Maps listing).
  - Changing the hours doesn't move or cancel bookings already made; they still show in the admin calendar.
  - A request blocks enough 30-minute slots to cover the total duration of the services picked. For example, a 60-min Luxe Facial at 10:00 blocks 10:00 and 10:30.
  - **Pending and accepted** requests block their time. **Declined and cancelled** ones release it.
  - **Settings → Booking** sets how many customers you can take at the same time. A time is unavailable once that many bookings overlap it.
  - If two people pick the same last spot at the same moment, the second is asked to choose another time.
- **Settings → Social media**: add up to 5 links (Instagram, Facebook, TikTok, YouTube, X, Threads, Pinterest, Snapchat, WhatsApp, Google reviews, Yelp or any other web address). Paste a link and the platform is picked for you; use the arrows to set the order. They're saved in Firestore (`settings/social`) and shown as icons in the **Contact** section and the footer of the website. With no links saved, both spots stay hidden.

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
- **Team** (super admin only): add staff accounts and choose which sections each one sees: Appointments, Rewards, Services & Prices, Analytics, Settings.
  - **Add a staff account**: enter their email and a password to create their login (or leave the password empty if the login already exists), pick sections, and click **Add account**.
  - Tap a section on an account to turn it on or off. It changes on their screen right away, and the database rules enforce it too, so hidden sections can't be reached another way.
  - **Reset password** emails them a link to choose a new password. **Remove** takes away all access.
  - A login with no sections can sign in but sees only a "No access yet" message.
  - **Login activity**: every sign-in attempt on the admin page (successful or failed, with the reason) and every password-reset request, with the IP address, approximate location and device. **Failed only** filters the list, and the count of failed attempts in the last 24 hours shows at the top. Tap an entry for full details. **Delete entries older than 90 days** clears old ones.
  - Anyone can add a *failed* entry (the person trying isn't signed in yet), so treat the list as a guide, not proof. A *successful* sign-in can only be recorded by that account itself.
- **Settings**: booking capacity, **notification emails** (who gets new booking requests; empty = the list in the email script), plus reward rules (punch-card size and reward, points per $1, and points needed to redeem with their $ value).

> **Updating from an earlier version?** Re-publish `firestore.rules`, because it now includes rules for `appointments`, `slots`, `visits` (analytics, now with IP/location/device fields), `logins` (login activity) and `private` (notification emails). Also open **Services & Prices** and set a duration for each service (services without one count as 30 min).

## Privacy

IP addresses and device details count as personal data in many places (e.g. GDPR in the EU/UK, CCPA in California). If you keep this logging on, mention it in a privacy notice on the website (what's collected, why, and how long it's kept). The 90-day delete buttons in **Analytics** and **Team → Login activity** help with that.

## Local testing with the emulator (optional)

```bash
firebase emulators:start --only firestore,auth --project demo-salon
```
```bash
python3 -m http.server 5500
```
Open `http://localhost:5500/admin.html?emulator`. The `?emulator` flag connects to the local emulators instead of the live project.
Create a test user in the emulator with the email listed in `firestore.rules`.
