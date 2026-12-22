const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middleware/auth.middleware');
const { authLimiter, accountLimiter } = require('../middleware/rateLimit.middleware');
const { validateLogin, validateResetPassword, validateChangePassword, validateForgotPassword, validateVerifyOTP } = require('../middleware/validation.middleware');
const authCtrl = require('../controllers/auth.controller');

const perAccount = accountLimiter();

router.post('/login', authLimiter, perAccount, validateLogin, authCtrl.login);
router.post('/login/verify', authLimiter, perAccount, authCtrl.verifyLogin);
router.post('/refresh', authCtrl.refresh);
router.post('/logout', authCtrl.logout);
router.post('/reset-password', verifyToken, validateResetPassword, authCtrl.resetPassword);
router.put('/profile', verifyToken, authCtrl.updateProfile);
router.put('/change-password', verifyToken, validateChangePassword, authCtrl.changePassword);
router.post('/forgot-password', authLimiter, validateForgotPassword, authCtrl.forgotPassword);
router.post('/verify-otp', authLimiter, perAccount, validateVerifyOTP, authCtrl.verifyOTP);
router.get('/me', verifyToken, authCtrl.getMe);
// Data-subject rights (DPDP Act)
router.get('/my-data', verifyToken, authCtrl.getMyData);
router.post('/deletion-request', verifyToken, authCtrl.requestDeletion);

module.exports = router;
