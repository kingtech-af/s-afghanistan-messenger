'use strict';
/** S+ privacy policy page, served at GET /privacy (and /privacy-policy). */
const PRIVACY_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>S+ Privacy Policy</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:760px;margin:0 auto;padding:24px 18px 48px;line-height:1.65;color:#14201a;background:#f6fbf8}
h1{color:#065f46}h2{color:#047857;margin-top:28px;font-size:1.15rem}
a{color:#047857}.note{background:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;padding:12px 16px}
</style>
</head>
<body>
<h1>S+ Privacy Policy</h1>
<p><strong>Last updated:</strong> 23 December 2026</p>
<p>S+ is a free messaging app with chat, groups, voice and video calls, and the Arabzada AI assistant. This page explains, honestly and in plain language, what data S+ collects and how it is used.</p>

<h2>Data we collect</h2>
<ul>
<li><strong>Account data:</strong> your email address, display name, country selected at registration, profile photo (if you add one), and your S+ ID. Your password is stored only as a secure hash — never in plain text.</li>
<li><strong>Messages and media:</strong> text messages, photos, voice messages and videos you send, in one-to-one and group chats, so they can be delivered and shown in your chat history.</li>
<li><strong>Presence:</strong> whether you are online and when you were last seen, shown to people you chat with.</li>
<li><strong>Technical data:</strong> basic server logs and IP addresses, used for security, abuse prevention and keeping the service running.</li>
</ul>

<h2>Important: messages are not end-to-end encrypted</h2>
<p class="note">S+ messages are stored on our server so your chat history is available when you sign in. They are <strong>not end-to-end encrypted</strong>, which means the people who operate the S+ server could technically access stored messages. Please do not send highly sensitive information through S+.</p>

<h2>Calls</h2>
<p>Voice and video calls connect directly between devices where possible (WebRTC). Our server only helps the call connect (signaling), and a relay server (TURN/STUN) may be used when a direct connection is not possible. Call audio and video are not recorded or stored by S+.</p>

<h2>Arabzada AI</h2>
<p>Messages you send to the Arabzada AI assistant are processed by third-party AI providers to generate replies. Do not share passwords or other secrets with the AI assistant.</p>

<h2>Email verification</h2>
<p>When you create an account, a verification code is sent to your email address through an email delivery provider. Your email is used for account verification and account-related messages only.</p>
<p>If you sign in with Google or Facebook, S+ receives only your name, email address (if the provider shares it) and provider account ID from that provider, and uses them to create or sign in to your S+ account. S+ never receives your Google or Facebook password.</p>

<h2>How data is used</h2>
<ul>
<li>To provide messaging, groups, calls and the AI assistant.</li>
<li>To let people find you by email, S+ ID or QR code when they search for you.</li>
<li>To protect accounts and prevent abuse (for example, login rate limiting).</li>
</ul>
<p>We do not sell your personal data. S+ currently shows no advertising; if that changes, this policy will be updated first.</p>

<h2>Where data is stored</h2>
<p>Data is stored on cloud hosting and database services used to run S+ (currently Render and Upstash). These providers process data only to host the service.</p>

<h2>Keeping and deleting data</h2>
<p><strong>Messages are automatically deleted from our server 48 hours after they are sent</strong> (text, photos, voice messages, videos and call records, in one-to-one and group chats). After that they no longer appear in chat history. Your account data is kept while your account exists. You can also delete your own messages earlier in the app, and you can delete your account in Settings, which removes your account. Backups may retain deleted data for a short time before being overwritten.</p>

<h2>Children</h2>
<p>S+ is not directed at children under 13. If you believe a child has created an account, contact us and we will remove it.</p>

<h2>Changes</h2>
<p>If this policy changes, the updated version will be published on this page with a new date.</p>

<h2>Contact</h2>
<p>Questions about privacy: <a href="mailto:kingjan050453@gmail.com">kingjan050453@gmail.com</a></p>
</body>
</html>`;

function sendPrivacy(res) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(PRIVACY_HTML),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Cache-Control': 'public, max-age=3600',
  });
  res.end(PRIVACY_HTML);
}

module.exports = { PRIVACY_HTML, sendPrivacy };
