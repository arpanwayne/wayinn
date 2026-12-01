# WhatsApp — connect and fix

Keys live in the database (per hotel, or Wayinn's shared number), never in git. Enter them in the super admin
(**Platform → WhatsApp** for the shared number, **Hotels → Edit** for a hotel's own number) or from the server:

```bash
cd ~/wayinn/backend
# shared Wayinn number (every hotel without its own uses it)
WA_PHONE_NUMBER_ID=... WA_WABA_ID=... WA_TOKEN='EAA...' WA_VERIFY_TOKEN=... WA_APP_SECRET=... npm run whatsapp -- set
# or one hotel's own number
WA_PHONE_NUMBER_ID=... WA_WABA_ID=... WA_TOKEN='EAA...' WA_VERIFY_TOKEN=... WA_APP_SECRET=... npm run whatsapp -- set --hotel 1

npm run whatsapp -- check            # add --hotel 1 for a hotel
```

`check` asks Meta about each piece and prints the fix for anything broken. The same check is the
**Check connection** button in Platform → WhatsApp, Hotels → Edit, and the owner's Setup → Messages & payments.

| Value | Where in Meta |
|---|---|
| Phone number ID | WhatsApp Manager / App → WhatsApp → API setup (not the phone number itself) |
| WhatsApp Business Account ID | Same page, "WhatsApp Business Account ID" (not the Business portfolio ID, not the app ID) |
| Access token | Business settings → System users → Generate token (permanent). The API-setup token dies after 24 h |
| Verify token | Any text you choose; type the same in Meta's webhook settings |
| App secret | App → Settings → Basic → App secret |

## The usual reasons it "doesn't work"

1. **Temporary token** (expired after 24 h) → permanent System User token.
2. **App not subscribed to the WhatsApp account** → incoming messages never arrive. `npm run whatsapp -- subscribe` or the **Subscribe app** button.
3. **Webhook not set** → Meta app → WhatsApp → Configuration: callback URL `https://<domain>/api/webhooks/whatsapp/<hotelId>` (or `/shared`), the verify token, subscribe the **messages** field. Must be https on the domain (`PUBLIC_APP_URL`), never the EC2 IP.
4. **Templates not approved** → "Create missing templates", wait for APPROVED. Business-started messages only go out with approved templates.
5. **Number not registered for Cloud API** → `npm run whatsapp -- register <6-digit PIN>` once.
6. **Test number** → Meta's test number only delivers to the (max 5) recipients added in API setup.
7. **Hotel switch off** → the hotel's Setup → Messages & payments → WhatsApp must be on.
