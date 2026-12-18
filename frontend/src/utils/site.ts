// Clinic contact details and external links, defined once so every page,
// footer and button points at the same place.
export const CLINIC = {
  phone: '+91 9363524174',
  phoneHref: 'tel:+919363524174',
  email: 'intelcounselling@gmail.com',
  emailHref: 'mailto:intelcounselling@gmail.com',
  addressLines: ['144, Seetha Patabi Nagar,', 'Maruthi Nagar, Ayappakkam,', 'Chennai, Tamil Nadu 600077, India.'],
  mapsHref: 'https://www.google.com/maps/search/?api=1&query=144+Seetha+Patabi+Nagar+Maruthi+Nagar+Ayappakkam+Chennai+600077',
};

// Set VITE_SHOW_GALLERY=false in Vercel (then redeploy) to hide the gallery section and its nav link.
export const SHOW_GALLERY = import.meta.env.VITE_SHOW_GALLERY !== 'false';

// Separate, school-issued Mindbridge portal (not the site account)
export const SCHOOL_PORTAL_URL = 'https://student.intelcounselling.in/login';

