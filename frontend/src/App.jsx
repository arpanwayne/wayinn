import { Routes, Route, Navigate } from 'react-router-dom';
import { useAuth } from './lib/auth.jsx';
import Layout, { NAV } from './components/Layout.jsx';
import { Loading } from './components/ui.jsx';
import Login from './pages/Login.jsx';
import FrontDesk from './pages/FrontDesk.jsx';
import Calendar from './pages/Calendar.jsx';
import Bookings from './pages/Bookings.jsx';
import BookingNew from './pages/BookingNew.jsx';
import BookingDetail from './pages/BookingDetail.jsx';
import Folio from './pages/Folio.jsx';
import Billing from './pages/Billing.jsx';
import Guests from './pages/Guests.jsx';
import GuestDetail from './pages/GuestDetail.jsx';
import Rooms from './pages/Rooms.jsx';
import Pos from './pages/Pos.jsx';
import Kitchen from './pages/Kitchen.jsx';
import Housekeeping from './pages/Housekeeping.jsx';
import Maintenance from './pages/Maintenance.jsx';
import Requests from './pages/Requests.jsx';
import Reports from './pages/Reports.jsx';
import Staff from './pages/Staff.jsx';
import Settings from './pages/Settings.jsx';
import Activity from './pages/Activity.jsx';
import InvoicePrint from './pages/InvoicePrint.jsx';
import GuestPortal from './pages/GuestPortal.jsx';
import PublicBooking from './pages/PublicBooking.jsx';
import Platform from './pages/Platform.jsx';
import Rates from './pages/Rates.jsx';
import Privacy from './pages/Privacy.jsx';

function Protected({ children }) {
  const { loading, user } = useAuth();
  if (loading) return <Loading />;
  if (!user) return <Navigate to="/login" replace />;
  return children;
}

// Page → permissions (any one is enough), same as the sidebar. Opening a page by its URL without access shows
// a message instead of a page that spins on "Loading…" because the API answers 403.
const NAV_PERMS = Object.fromEntries(NAV.filter(([to]) => to !== '/').map(([to, , perms]) => [to.slice(1), perms]));
const EXTRA_PERMS = { 'bookings/new': ['bookings.create'], 'bookings/:id': ['bookings.view'], 'folios/:id': ['folio.view'], 'guests/:id': ['guests.view'] };

function NoAccess() {
  return (
    <div className="mx-auto max-w-md py-16 text-center">
      <div className="text-lg font-semibold">Aapke paas is page ka access nahi hai</div>
      <p className="mt-2 text-sm text-ink-500">You don't have access to this page. Ask the hotel owner if you need it.</p>
      <a href="/" className="btn-primary mt-6 inline-block">Go to my home screen</a>
    </div>
  );
}

function Guard({ path, children }) {
  const { can } = useAuth();
  const perms = EXTRA_PERMS[path] || NAV_PERMS[path];
  if (perms && !can(...perms)) return <NoAccess />;
  return children;
}

function Home() {
  const { can } = useAuth();
  if (can('bookings.view')) return <FrontDesk />;
  if (can('kitchen.view') && !can('pos.order')) return <Navigate to="/kitchen" replace />;
  if (can('pos.order')) return <Navigate to="/pos" replace />;
  if (can('hk.view')) return <Navigate to="/housekeeping" replace />;
  if (can('maintenance.view')) return <Navigate to="/maintenance" replace />;
  return <div className="text-ink-500">No modules assigned. Ask your manager for access.</div>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/privacy" element={<Privacy />} />
      <Route path="/privacy-policy" element={<Navigate to="/privacy" replace />} />
      <Route path="/g/:token" element={<GuestPortal />} />
      <Route path="/book/:slug" element={<PublicBooking />} />
      <Route path="/platform/*" element={<Platform />} />
      <Route path="/print/invoice/:id" element={<Protected><InvoicePrint /></Protected>} />
      <Route element={<Protected><Layout /></Protected>}>
        <Route index element={<Home />} />
        <Route path="calendar" element={<Guard path="calendar"><Calendar /></Guard>} />
        <Route path="bookings" element={<Guard path="bookings"><Bookings /></Guard>} />
        <Route path="bookings/new" element={<Guard path="bookings/new"><BookingNew /></Guard>} />
        <Route path="bookings/:id" element={<Guard path="bookings/:id"><BookingDetail /></Guard>} />
        <Route path="folios/:id" element={<Guard path="folios/:id"><Folio /></Guard>} />
        <Route path="billing" element={<Guard path="billing"><Billing /></Guard>} />
        <Route path="guests" element={<Guard path="guests"><Guests /></Guard>} />
        <Route path="guests/:id" element={<Guard path="guests/:id"><GuestDetail /></Guard>} />
        <Route path="rooms" element={<Guard path="rooms"><Rooms /></Guard>} />
        <Route path="pos" element={<Guard path="pos"><Pos /></Guard>} />
        <Route path="kitchen" element={<Guard path="kitchen"><Kitchen /></Guard>} />
        <Route path="housekeeping" element={<Guard path="housekeeping"><Housekeeping /></Guard>} />
        <Route path="maintenance" element={<Guard path="maintenance"><Maintenance /></Guard>} />
        <Route path="requests" element={<Guard path="requests"><Requests /></Guard>} />
        <Route path="reports" element={<Guard path="reports"><Reports /></Guard>} />
        <Route path="staff" element={<Guard path="staff"><Staff /></Guard>} />
        <Route path="rates" element={<Guard path="rates"><Rates /></Guard>} />
        <Route path="settings" element={<Guard path="settings"><Settings /></Guard>} />
        <Route path="activity" element={<Guard path="activity"><Activity /></Guard>} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
