# Connecting Ezzie to WhatsApp with Meta's Cloud API

Ezzie (the AI assistant) answers WhatsApp messages through Meta's WhatsApp Cloud API
when these settings are present on the server. If they are missing, it falls back to
Twilio, and if neither is set up, WhatsApp is off (the website chat still works).

Meta changes its dashboards often, so menu names below may differ slightly.

## Before you start

- **The phone number.** A number used for the Cloud API normally cannot stay registered
  in the WhatsApp or WhatsApp Business app on a phone. Either use a number that is not on
  WhatsApp, remove it from the app first, or check whether Meta offers "coexistence" for
  your number during setup (it lets the WhatsApp Business app and the API share a number).
  The number must be able to receive an SMS or voice call for verification.
- **Business verification.** Meta asks for company details and documents. Until it is done,
  the number has low messaging limits and the display name may not be approved.
- **Billing.** Add a payment method in WhatsApp Manager. Replies to messages customers
  send you have been free in Meta's recent pricing; messages you start (templates) are paid.

## 1. Business portfolio and app

1. Create or open the Mineazy business portfolio at https://business.facebook.com.
2. At https://developers.facebook.com, choose **My Apps → Create app**. Pick the use case
   for WhatsApp ("Connect with customers through WhatsApp"), app type **Business**, and
   link it to the Mineazy business portfolio.
3. In the app, open **WhatsApp → API Setup**. Add the shop's phone number, verify it, and
   set the display name ("Mineazy" or similar; Meta reviews it).
4. Write down the **Phone number ID** shown for that number (not the phone number itself).

## 2. A permanent access token

The token on the API Setup page expires after 24 hours. Make a permanent one:

1. In https://business.facebook.com/settings choose **Users → System users → Add**.
   Give it a name such as `mineazy-shop` and the **Admin** role.
2. **Assign assets**: the app (full control) and the WhatsApp account (full control).
3. **Generate new token** for the app, expiry **Never**, with the permissions
   `whatsapp_business_messaging` and `whatsapp_business_management`.
4. Copy the token straight into cPanel (next section). Don't email it or paste it into chats.

## 3. Settings on the server

In cPanel, **Setup Node.js App → shop → Environment variables**, add:

| Name | Value |
|---|---|
| `WHATSAPP_ACCESS_TOKEN` | the system user token |
| `WHATSAPP_PHONE_NUMBER_ID` | the Phone number ID from step 1 |
| `WHATSAPP_APP_SECRET` | the app's **App secret** (App settings → Basic → Show) |
| `WHATSAPP_VERIFY_TOKEN` | any long random phrase you make up, e.g. three random words and a number |

Optional: `WHATSAPP_API_VERSION` (default `v23.0`) if Meta retires that Graph API version.

Click **Save**, then **Restart**.

## 4. Point Meta's webhook at the shop

1. In the app, open **WhatsApp → Configuration → Webhook → Edit**.
2. **Callback URL**: `https://mineazy.co.zw/api/whatsapp/meta/webhook`
3. **Verify token**: exactly the `WHATSAPP_VERIFY_TOKEN` you set above.
4. Click **Verify and save**. (This only works after the server restart in step 3.)
5. Under **Webhook fields**, subscribe to **messages**.
6. Switch the app to **Live** mode (top of the app dashboard). Meta asks for a privacy
   policy URL; use https://www.mineazy.co.zw/privacy.

## 5. Test

Send a WhatsApp message to the shop number, e.g. "Do you have 6205 bearings?". Ezzie should
answer within a few seconds, and the chat appears under **AI Assistant** in the admin.

If nothing comes back:

- The server log (`~/shop/stderr.log`) says `WhatsApp (Meta) webhook rejected: invalid signature`:
  `WHATSAPP_APP_SECRET` doesn't match the app's App secret.
- `WHATSAPP_APP_SECRET is not set`: the settings weren't saved, or the app wasn't restarted.
- `WhatsApp Cloud API error 190`: the access token is wrong or expired.
- `WhatsApp Cloud API error 131030`: in development mode Meta only delivers to numbers added
  as test recipients; switch the app to Live.
- Nothing in the log at all: the webhook isn't subscribed to **messages**, or the callback URL
  is wrong.

## Staff replies and the 24-hour window

Staff can reply from the admin's **AI Assistant** page. WhatsApp only allows free-form replies
within 24 hours of the customer's last message; after that, the admin shows an error and you
need to contact the customer another way (or by an approved template, which this app doesn't
send yet).
