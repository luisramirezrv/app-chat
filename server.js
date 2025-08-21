import express from 'express';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { google } from 'googleapis';
import { body, validationResult } from 'express-validator';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const GMAIL_USER = process.env.GMAIL_USER;
const SENDER_NAME = process.env.SENDER_NAME || 'App Chat Notifications';
const PROFESSOR_EMAIL = process.env.PROFESSOR_EMAIL || 'chcardenasto@uide.edu.ec';
const STUDENT_NAME = process.env.STUDENT_NAME || 'Estudiante';

const CREDENTIALS_PATH = path.join(__dirname, 'client_secret.json');
const TOKEN_PATH = path.join(__dirname, 'token.json');
const MESSAGES_LOG = path.join(__dirname, 'messages.log');

if (!GMAIL_USER) {
    console.error('Falta GMAIL_USER en .env');
    process.exit(1);
}

// ---- CARGA CREDENCIALES OAuth2 ----
let credentials;
try {
    credentials = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf-8'));
} catch (e) {
    console.error('No se pudo leer client_secret.json. Asegúrate de crearlo:', e.message);
    process.exit(1);
}

const { client_id, client_secret, redirect_uris } = credentials.web;
const oAuth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    redirect_uris && redirect_uris[0]
);

if (fs.existsSync(TOKEN_PATH)) {
    const token = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf-8'));
    oAuth2Client.setCredentials(token);
}

const gmail = google.gmail({ version: 'v1', auth: oAuth2Client });

const app = express();
app.use(express.json());

// ---- RUTAS PARA AUTORIZAR CON GOOGLE ----
const SCOPES = ['https://www.googleapis.com/auth/gmail.send'];

app.get('/oauth2/url', (req, res) => {
    const url = oAuth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: SCOPES,
        prompt: 'consent'
    });
    res.json({ authUrl: url });
});

app.get('/oauth2/callback', async (req, res) => {
    try {
        const code = req.query.code;
        const { tokens } = await oAuth2Client.getToken(code);
        oAuth2Client.setCredentials(tokens);
        fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));
        res.send(`
      <h2>Autorizado correctamente ✅</h2>
      <p>Ya puedes cerrar esta ventana y probar <code>POST /send-message</code> en Postman.</p>
    `);
    } catch (err) {
        console.error(err);
        res.status(500).send('Error al obtener token OAuth2');
    }
});

app.get('/status', async (req, res) => {
    const authorized = fs.existsSync(TOKEN_PATH);
    res.json({
        authorized,
        gmailUser: GMAIL_USER,
        professor: PROFESSOR_EMAIL
    });
});

// ---- VALIDACIONES REQUERIDAS ----
const validations = [
    body('from').isEmail().withMessage('Campo "from" debe ser un email válido'),
    body('to').isEmail().withMessage('Campo "to" debe ser un email válido'),
    body('message')
        .isString()
        .isLength({ min: 5 })
        .withMessage('Campo "message" debe tener mínimo 5 caracteres'),
    body('to').custom((value, { req }) => {
        if (value === req.body.from) {
            throw new Error('"from" y "to" deben ser diferentes');
        }
        return true;
    })
];

// ---- TEMPLATE HTML DE LA NOTIFICACIÓN ----
function buildHtml({ from, to, message, timestamp }) {
    return `
    <h2>Prueba de Aplicación de Chat</h2>
    <p><strong>Estudiante:</strong> ${escapeHtml(STUDENT_NAME)}</p>
    <p><strong>Mensaje original de:</strong> ${escapeHtml(from)}</p>
    <p><strong>Mensaje para:</strong> ${escapeHtml(to)}</p>
    <p><strong>Contenido:</strong> ${escapeHtml(message)}</p>
    <hr>
    <p>Esta es mi prueba usando Gmail OAuth2 API con Express.js para el laboratorio de app-chat.</p>
    <p><strong>Fecha:</strong> ${escapeHtml(timestamp)}</p>
  `;
}

function escapeHtml(s = '') {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

// ---- CONSTRUCCIÓN DEL RFC 2822 (raw) ----
function makeEmailRaw({ to, subject, fromHeader, html }) {
    const messageParts = [
        `To: ${to}`,
        `From: ${fromHeader}`,
        `Subject: ${subject}`,
        'MIME-Version: 1.0',
        'Content-Type: text/html; charset=UTF-8',
        '',
        html
    ];
    const message = messageParts.join('\r\n');
    // Base64 url-safe
    return Buffer.from(message)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

// ---- ENDPOINT REQUERIDO ----
app.post('/send-message', validations, async (req, res) => {
    const errors = validationResult(req);
    const now = new Date().toISOString();

    if (!errors.isEmpty()) {
        return res.status(400).json({
            success: false,
            error: errors.array().map(e => e.msg).join('; '),
            messageStored: false,
            notificationSent: false
        });
    }

    const payload = {
        from: req.body.from,
        to: req.body.to,
        message: req.body.message,
        timestamp: now
    };

    try {
        fs.appendFileSync(MESSAGES_LOG, JSON.stringify(payload) + '\n', 'utf-8');
    } catch (err) {
        return res.status(500).json({
            success: false,
            error: `No se pudo almacenar el mensaje: ${err.message}`,
            messageStored: false,
            notificationSent: false
        });
    }

    // Verificar autorización OAuth2
    if (!fs.existsSync(TOKEN_PATH)) {
        return res.status(401).json({
            success: false,
            error: 'No autorizado: primero abre /oauth2/url y completa el flujo OAuth2',
            messageStored: true,
            notificationSent: false
        });
    }

    // Preparar email
    const html = buildHtml(payload);
    const subject = `Prueba app-chat - ${STUDENT_NAME}`;
    const fromHeader = `${SENDER_NAME} <${GMAIL_USER}>`;

    const raw = makeEmailRaw({
        to: PROFESSOR_EMAIL,
        subject,
        fromHeader,
        html
    });

    try {
        const result = await gmail.users.messages.send({
            userId: 'me',
            requestBody: { raw }
        });

        const emailId = result?.data?.id || null;

        return res.status(200).json({
            success: true,
            messageStored: true,
            notificationSent: true,
            emailId,
            timestamp: now
        });
    } catch (err) {
        console.error('Error enviando email:', err?.response?.data || err.message);
        return res.status(500).json({
            success: false,
            error: `Fallo al enviar notificación: ${err.message}`,
            messageStored: true,
            notificationSent: false
        });
    }
});

app.listen(PORT, () => {
    console.log(`app-chat escuchando en http://localhost:${PORT}`);
    console.log('1) Abre http://localhost:3000/oauth2/url para autorizar Gmail');
});
