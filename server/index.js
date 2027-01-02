require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { PICTURE_DIR, onlyPictures } = require('./lib/profilePictures');

const app = express();

// Earlier versions put people's email addresses into generated avatar links. They are
// never sent out, wherever they are still stored.
app.set('json replacer', (key, value) =>
  (/avatar/.test(key) && typeof value === 'string' && value.startsWith('https://i.pravatar.cc/') ? null : value));

// Enhanced CORS configuration - Production Ready
const getAllowedOrigins = () => {
  const clientOrigin = process.env.CLIENT_ORIGIN;

  const allowed = [
    'http://localhost:5173',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000'
  ];

  // Add production URLs
  if (clientOrigin) {
    allowed.push(clientOrigin);
  }

  // Add render production URLs (wildcard support)
  if (process.env.NODE_ENV === 'production') {
    // Allow any onrender.com domain for now (can be restricted later)
    allowed.push(/\.onrender\.com$/);
  }

  console.log('✔ CORS allowed origins:', allowed);
  return allowed;
};

app.use(cors({
  origin: function (origin, callback) {
    const allowed = getAllowedOrigins();

    // Allow requests with no origin (mobile apps, curl requests)
    if (!origin) {
      callback(null, true);
      return;
    }

    // Check if origin is in allowed list
    const isAllowed = allowed.some(allowedOrigin => {
      if (typeof allowedOrigin === 'string') {
        return origin === allowedOrigin;
      } else if (allowedOrigin instanceof RegExp) {
        return allowedOrigin.test(origin);
      }
      return false;
    });

    if (isAllowed) {
      callback(null, true);
    } else {
      console.warn(`CORS blocked: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  optionsSuccessStatus: 200
}));

// Security headers for Google OAuth
app.use((req, res, next) => {
  res.setHeader('Cross-Origin-Opener-Policy-Report-Only', 'same-origin-allow-popups');
  res.setHeader('Cross-Origin-Embedder-Policy-Report-Only', 'require-corp');
  next();
});

app.use(express.json());
app.use('/uploads', onlyPictures, express.static(PICTURE_DIR));

// Health check
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    app: 'Asha (आशा)',
    timestamp: new Date().toISOString()
  });
});

// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/profile', require('./routes/profile'));
app.use('/api/specialists', require('./routes/specialists'));
app.use('/api/appointments', require('./routes/appointments'));
app.use('/api/community', require('./routes/community'));
app.use('/api/resources', require('./routes/resources'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/routine', require('./routes/routine'));
app.use('/api/disability-checklist', require('./routes/disability-checklist'));

// Admin Routes
app.use('/api/admin', require('./routes/admin'));
app.use('/api/admin', require('./routes/admin_advanced'));
app.use('/api/admin/dashboard', require('./routes/admin_dashboard'));
app.use('/api/admin/content', require('./routes/admin_content'));
app.use('/api/admin/users', require('./routes/admin_users'));
app.use('/api/admin/therapist-verification', require('./routes/admin_therapist_verification'));
app.use('/api/admin/organization-verification', require('./routes/admin_organization_verification'));

// Organizations Routes
app.use('/api/organizations', require('./routes/organizations'));
app.use('/api/invitations', require('./routes/invitations'));
app.use('/api/org-dashboard', require('./routes/organization_dashboard'));
app.use('/api/org-appointments', require('./routes/org_appointments'));
app.use('/api/org-events', require('./routes/org_events'));
app.use('/api/org-reports', require('./routes/org_reports'));

// Therapist Routes
app.use('/api/therapists', require('./routes/therapists'));
app.use('/api/therapist/appointments', require('./routes/therapist_appointments'));

// Verification Routes
app.use('/api/verification', require('./routes/verification'));

// Messaging Routes
app.use('/api/messages', require('./routes/messaging'));

// Advanced Appointments Routes
app.use('/api/appointments', require('./routes/appointments_advanced'));

// 404
app.use((req, res) => {
  console.warn(`404: ${req.method} ${req.path}`);
  res.status(404).json({ error: 'Not found' });
});

// Error handler
app.use((err, _req, res, next) => {
  console.error('Express error:', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({
    error: 'Server error',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

// Tests load the app without starting it.
if (require.main === module) {
  const PORT = process.env.PORT || 3001;
  require('./lib/documentStorage').startDocumentCleanup();
  require('./lib/booking').startRequestExpiry();

  app.listen(PORT, () => {
    console.log(`✔ Asha API running on port ${PORT}`);
    console.log(`✔ Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`✔ CLIENT_ORIGIN: ${process.env.CLIENT_ORIGIN || 'not set (using default localhost)'}`);
    console.log(`✔ Database: ${process.env.DATABASE_URL ? 'configured' : 'not configured'}`);
  });
}

module.exports = app;
