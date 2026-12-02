import { Logo } from '../components/Layout.jsx';

// Public privacy policy. Meta needs this URL to switch the WhatsApp app to Live, so it must open without login.
const UPDATED = '2 December 2026';
const CONTACT_EMAIL = 'wayneesolutions@gmail.com';
const CONTACT_PHONE = '+91 83600 98455';

function Section({ id, title, children }) {
  return (
    <section id={id} className="space-y-3">
      <h2 className="text-xl font-semibold text-ink-900">{title}</h2>
      <div className="space-y-3 text-ink-700">{children}</div>
    </section>
  );
}

export default function Privacy() {
  return (
    <div className="min-h-screen bg-white">
      <header className="border-b border-ink-100">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-6 py-5">
          <a href="/"><Logo /></a>
          <a href="/login" className="text-sm text-ink-500 hover:text-ink-900">Sign in</a>
        </div>
      </header>

      <main className="mx-auto max-w-3xl space-y-10 px-6 py-10 leading-relaxed">
        <div>
          <h1 className="text-3xl">Privacy policy</h1>
          <p className="mt-2 text-sm text-ink-500">Last updated: {UPDATED}</p>
        </div>

        <Section id="who" title="Who we are">
          <p>
            Wayinn is hotel management software made and run by Wayne E Solutions, Model Town, Ludhiana, Punjab 141002,
            India. Hotels use Wayinn for bookings, front desk, billing, restaurant orders, housekeeping and maintenance,
            and to send WhatsApp messages to their guests, staff and owners.
          </p>
          <p>
            This policy explains what information Wayinn handles, why, and who it is shared with. "We" means Wayne E
            Solutions. "Hotel" means a hotel that uses Wayinn.
          </p>
        </Section>

        <Section id="roles" title="Hotels and us">
          <p>
            Each hotel decides what information about its guests it collects and why. The hotel is responsible for that
            information. We store and process it on the hotel's behalf, only to run Wayinn for that hotel. If you stayed
            at a hotel that uses Wayinn and have a question about your data, you can contact the hotel or us.
          </p>
        </Section>

        <Section id="what" title="What information Wayinn handles">
          <ul className="list-disc space-y-2 pl-6">
            <li><b>Guests:</b> name, mobile number, email, city, stay dates, room, bills and payments, special requests, and identity documents (such as Aadhaar, passport, driving licence or voter ID) that the hotel records at check-in.</li>
            <li><b>Hotel staff and owners:</b> name, mobile number, email, role, and a record of actions taken in Wayinn (for example who recorded a payment or gave a discount).</li>
            <li><b>WhatsApp messages:</b> messages Wayinn sends for the hotel (booking and check-in confirmations, payment receipts, housekeeping and maintenance alerts, owner alerts and reports) and replies sent to the hotel's WhatsApp number (for example a guest's ID photo, a staff reply such as DONE or FIXED, or an owner command such as STATUS).</li>
            <li><b>Technical data:</b> server logs such as IP address, browser type and time of requests, used to keep the service secure and working.</li>
          </ul>
        </Section>

        <Section id="why" title="Why we use it">
          <ul className="list-disc space-y-2 pl-6">
            <li>To run the hotel's bookings, stays, bills, GST invoices and operations.</li>
            <li>To send the WhatsApp messages the hotel has switched on, and to act on replies sent to the hotel's WhatsApp number.</li>
            <li>To keep accounts secure, keep an activity log, and fix problems.</li>
          </ul>
          <p>We do not sell personal information and we do not use it for advertising.</p>
        </Section>

        <Section id="whatsapp" title="WhatsApp">
          <p>
            Wayinn sends and receives WhatsApp messages through the WhatsApp Business Platform (Cloud API) provided by
            Meta. Message content and phone numbers pass through Meta's systems to be delivered, under Meta's own terms
            and privacy policy. A message is only sent when the hotel has switched that message on. Wayinn answers owner
            commands only from the mobile numbers the hotel has saved as owner numbers.
          </p>
          <p>
            If you do not want WhatsApp messages from a hotel, reply to the hotel or ask the hotel to remove your number.
          </p>
        </Section>

        <Section id="sharing" title="Who we share it with">
          <ul className="list-disc space-y-2 pl-6">
            <li><b>Meta (WhatsApp):</b> to deliver and receive WhatsApp messages.</li>
            <li><b>Payment providers</b> (such as Razorpay), only when the hotel connects them, to take online payments.</li>
            <li><b>Online booking channels and Google Hotels</b>, only when the hotel connects them, to share room rates and availability.</li>
            <li><b>Hosting:</b> Wayinn runs on Amazon Web Services servers in Mumbai, India.</li>
            <li><b>Authorities</b>, when Indian law requires it.</li>
          </ul>
        </Section>

        <Section id="security" title="How we protect it">
          <p>
            Wayinn is served over HTTPS. Each hotel sees only its own data, and staff see only the modules their role
            allows. Database backups are kept on the server and older backups are removed automatically.
          </p>
        </Section>

        <Section id="retention" title="How long we keep it">
          <p>
            We keep a hotel's data while the hotel uses Wayinn, and as long as the hotel needs it for its legal and tax
            records. A hotel can delete a guest's identity documents in Wayinn at any time. When a hotel stops using
            Wayinn, it can ask us to delete its data.
          </p>
        </Section>

        <Section id="data-deletion" title="Your rights and how to delete your data">
          <p>
            Under India's Digital Personal Data Protection Act, 2023, you can ask to see, correct or delete your personal
            data, and withdraw consent you gave earlier.
          </p>
          <p>
            Contact the hotel you stayed at, or email us at <a className="underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> with
            your name, mobile number and the hotel's name. We will confirm with the hotel and reply within 30 days.
            Some records, such as GST invoices, may have to be kept for the period the law requires.
          </p>
        </Section>

        <Section id="changes" title="Changes to this policy">
          <p>If we change this policy, we will update the date at the top of this page.</p>
        </Section>

        <Section id="contact" title="Contact">
          <p>
            Wayne E Solutions<br />
            Above Castrol shop, adjoining Neelgiri Hotel, Model Town, Ludhiana, Punjab 141002, India<br />
            Email: <a className="underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a><br />
            Phone: {CONTACT_PHONE}
          </p>
        </Section>
      </main>

      <footer className="border-t border-ink-100">
        <div className="mx-auto max-w-3xl px-6 py-6 text-xs text-ink-500">© Wayne E Solutions · Wayinn</div>
      </footer>
    </div>
  );
}
