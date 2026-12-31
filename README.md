# SANKAR M

A simple, mobile-first, 100% offline Progressive Web App (PWA) built with plain HTML, CSS, and JavaScript to track personal and friend-owned credit & debit cards.

- **Zero backend, zero analytics:** All data is stored locally on your device in IndexedDB.
- **App Lock:** Protected by a 6-digit PIN (hashed with PBKDF2-SHA256).
- **Billing & Partial Payments:** Assigns purchases to monthly bills using each card's statement date, supports multiple partial payments, carries unpaid balances forward, and lets you enter actual statement amounts (including interest & charges) and minimum due.
- **Friend Balances:** Tracks what you owe each friend for their credit or debit cards.
- **Reminders & Backups:** Highlights dues within 5 days, exports `.ics` calendar reminders, exports multi-sheet Excel (`.xlsx`) files, and creates password-protected AES-256-GCM encrypted backups with a monthly reminder.

---

## Deploying from GitHub to Vercel

1. Push this folder to a new GitHub repository (public or private).
2. Log in to [Vercel](https://vercel.com) and click **Add New → Project**.
3. Import your GitHub repository.
4. Leave the build settings as-is:
   - **Framework Preset:** Other
   - **Build Command:** *(leave empty)*
   - **Output Directory:** `.` *(or leave empty)*
5. Click **Deploy**. Vercel will serve the static PWA over HTTPS, which is required for offline caching and phone installation.

---

## Installing on Your Phone

### Android (Chrome)
1. Open your deployed Vercel URL in **Google Chrome**.
2. Wait a few seconds for the page to load, then tap the **⋮** menu in the top-right corner.
3. Tap **Add to Home screen** (or **Install app**).
4. Confirm by tapping **Install**. The app will now open full-screen and work offline.

### iPhone / iPad (Safari)
1. Open your deployed Vercel URL in **Safari** (must be Safari, not Chrome on iOS).
2. Tap the **Share** button (square with an upward arrow) at the bottom.
3. Scroll down and tap **Add to Home Screen**.
4. Tap **Add** in the top-right corner.

---

## Running Locally & Testing

To run the unit tests for billing cycles, partial payments, carry-forward, and friend balances:

```bash
node --test tests/ledger.test.mjs
```

To preview locally in a browser, serve the directory with any static HTTP server (needed for ES modules and Service Worker):

```bash
npx serve .
```
