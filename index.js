// index.js - Bonü Backend v9.9.6-DESCRIPCIONES-LARGAS 2026-12-20 (base v9.9.5-GUARDIAN-3EN1)
// [V9.9.6] Pedido de Alberto: descripciones DETALLADAS (~2,000 caracteres, como su ejemplo
// del set de karaoke). 3 cambios quirúrgicos: (1) /admin-textos-ia acepta hasta 4,000
// caracteres (antes recortaba a 900 — por eso las descripciones salían cortas);
// (2) el detector de pendientes marca también 'desc-corta' (texto presente pero corto,
// < 600 caracteres) para que la IA las reescriba DETALLADAS; (3) cada pendiente lleva
// su texto actual como material base para que la IA NO invente datos.
// index.js - Bonü Backend v8.1 PRODUCCIÓN COMPLETA (Checkout API + Dashboard + WebSocket + Auditoría + Reportes)
// v8.1: FIXES AliExpress — firma HMAC-SHA256 correcta, ciclo de tokens con expiraciones,
// callback OAuth /api/aliexpress/callback, token desde Firestore (no env var) y mapeo real de campos del producto.
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const admin = require('firebase-admin');
const nodemailer = require('nodemailer');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const http = require('http');
const https = require('https');
const socketIo = require('socket.io');

const app = express();
const PORT = process.env.PORT || 3001;
const NODE_ENV = process.env.NODE_ENV || 'production';

/* ========== SEGURIDAD ========== */
app.use(helmet({ 
    contentSecurityPolicy: false, 
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" }
}));
app.set('trust proxy', 1);

const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: NODE_ENV === 'production' ? 100 : 1000,
    message: { success: false, error: 'Demasiadas peticiones. Intenta más tarde.' },
    standardHeaders: true,
    legacyHeaders: false
});
app.use('/api/', globalLimiter);

const checkoutLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 3,
    message: { success: false, error: 'Demasiados intentos de compra. Espera 1 minuto.' }
});

const paymentLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    message: { success: false, error: 'Demasiados intentos de pago.' }
});

/* ========== EMAIL ========== */
let emailTransporter = null;
let emailConfigurado = false;
if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
    try {
        emailTransporter = nodemailer.createTransport({
            service: process.env.EMAIL_SERVICE || 'gmail',
            auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
            pool: true,
            connectionTimeout: 10000
        });
        emailConfigurado = true;
        console.log('✅ Email configurado');
    } catch (error) { 
        console.warn('⚠️ Email error:', error.message); 
    }
}

function formatCurrency(amount) {
    return new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(amount);
}

function isValidEmail(email) {
    const regex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return regex.test(email);
}

function sanitize(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// ===== OPTIMIZACIÓN DE IMÁGENES CON CLOUDINARY =====
function getOptimizedImageUrl(imageUrl, width = 500, height = 500, crop = 'fill') {
    if (!imageUrl) return null;
    
    // Si Cloudinary está configurado y la imagen es de ImgBB, usar Cloudinary como proxy
    if (CLOUDINARY_CLOUD_NAME && imageUrl.includes('i.ibb.co')) {
        return `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/image/fetch/w_${width},h_${height},c_${crop},f_auto,q_auto/${encodeURIComponent(imageUrl)}`;
    }
    
    // Si la imagen es de Unsplash, agregar parámetros
    if (imageUrl.includes('unsplash.com')) {
        const separator = imageUrl.includes('?') ? '&' : '?';
        return `${imageUrl}${separator}w=${width}&h=${height}&fit=crop&crop=center&auto=format`;
    }
    
    // Si Cloudinary está configurado, usarlo para cualquier imagen
    if (CLOUDINARY_CLOUD_NAME) {
        return `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/image/fetch/w_${width},h_${height},c_${crop},f_auto,q_auto/${encodeURIComponent(imageUrl)}`;
    }
    
    // Fallback: devolver la imagen original
    return imageUrl;
}

function getOptimizedProductImages(product) {
    if (!product || !product.imagenes || !Array.isArray(product.imagenes)) {
        return product;
    }
    
    return {
        ...product,
        imagenes: product.imagenes.map(img => getOptimizedImageUrl(img)),
        thumbnail: product.imagenes[0] ? getOptimizedImageUrl(product.imagenes[0], 200, 200) : null,
        medium: product.imagenes[0] ? getOptimizedImageUrl(product.imagenes[0], 400, 400) : null,
        large: product.imagenes[0] ? getOptimizedImageUrl(product.imagenes[0], 800, 800) : null
    };
}
/* ========== [ENTREGA 2026-11-10] Correo de agradecimiento + fechas aproximadas ========== */
/* Promesa de entrega: 7 a 20 días hábiles (fechas concretas calculadas desde la compra). */
const ENTREGA_MIN_HABILES = 7;
const ENTREGA_MAX_HABILES = 20;
function sumarDiasHabiles(dias, desde = new Date()) {
    /* Base en hora de México (UTC-6 fijo, sin horario de verano).
       Se fija mediodía UTC para que la fecha es-MX nunca ruede un día. */
    const d = new Date(desde.getTime() - 6 * 3600 * 1000);
    d.setUTCHours(12, 0, 0, 0);
    let agregados = 0;
    while (agregados < dias) {
        d.setUTCDate(d.getUTCDate() + 1);
        const w = d.getUTCDay();
        if (w !== 0 && w !== 6) agregados++; /* sábados y domingos no cuentan */
    }
    return d;
}
function fechaEntregaTxt(d) {
    const s = d.toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Mexico_City' });
    return s.charAt(0).toUpperCase() + s.slice(1);
}
/* Referencias públicas de los proveedores (días hábiles; varían por aduana y temporada):
   · AliExpress Standard a México: 7 a 30 (hasta 45 en temporada alta) — es.aliexpress.com
   · CJ Dropshipping (CJPaket/CJPacket) a México: 12 a 25 — blog oficial CJ */
function refsProveedorDe(items) {
    const tiene = (p) => (items || []).some(it => String(it.proveedor || '').toLowerCase().includes(p));
    const refs = [];
    if (tiene('aliexpress')) refs.push('<b>AliExpress:</b> 7 a 30 días hábiles');
    if (tiene('cj')) refs.push('<b>CJ Dropshipping:</b> 12 a 25 días hábiles');
    return refs;
}

/* ========== NOTA DE COMPRA PROFESIONAL ========== */
async function sendConfirmationEmail(orderData) {
    if (!emailConfigurado || !emailTransporter) return false;
    
    const { 
        orderId, 
        customerEmail, 
        customerName, 
        total, 
        items, 
        shippingAddress, 
        paymentMethod, 
        date,
        subtotal = 0,
        envio = 0,
        iva = 0,
        descuento = 0,
        cashbackUsado = 0,
        rfc = '',
        razonSocial = '',
        regimenFiscal = '',
        usoCFDI = '',
        requireInvoice = false,
        phone = '',
        estado = 'pagado',
        cuponAplicado = ''
    } = orderData;
    
    const safeName = sanitize(customerName);
    const safeAddress = sanitize(typeof shippingAddress === 'string' ? shippingAddress : shippingAddress?.direccion || '');
    const safeRfc = sanitize(rfc);
    const safeRazonSocial = sanitize(razonSocial);
    const safeRegimenFiscal = sanitize(regimenFiscal);
    const safeUsoCFDI = sanitize(usoCFDI);
    const safePhone = sanitize(phone);
    const safeCupon = sanitize(cuponAplicado);
    
    const itemsHtml = (items || []).map(item => {
        const precioItem = (item.precioReal || item.precio || 0) * (item.cantidad || 1);
        return `
            <tr>
                <td style="padding:8px 4px;border-bottom:1px solid #e5e7eb;font-size:14px;">${sanitize(item.nombre)}</td>
                <td style="padding:8px 4px;border-bottom:1px solid #e5e7eb;font-size:14px;text-align:center;">x${item.cantidad || 1}</td>
                <td style="padding:8px 4px;border-bottom:1px solid #e5e7eb;font-size:14px;text-align:right;">${formatCurrency(precioItem)}</td>
            </tr>
        `;
    }).join('');
    
    /* [ENTREGA 2026-11-10] fechas aproximadas de entrega para este pedido */
    const baseEntrega = date ? new Date(date) : new Date();
    const fMin = fechaEntregaTxt(sumarDiasHabiles(ENTREGA_MIN_HABILES, baseEntrega));
    const fMax = fechaEntregaTxt(sumarDiasHabiles(ENTREGA_MAX_HABILES, baseEntrega));
    const refsProv = refsProveedorDe(items);
    
    const empresa = {
        nombre: 'Bonü Marketplace',
        direccion: '2da de Iztacihuatl #20, Col. El Popo, Atlixco, Puebla',
        telefono: '322 270 0732',
        email: 'bonu.marketplace@gmail.com',
        rfc: 'CAGJ791031159',
        sitio: 'https://bonü.com'
    };
    
    const fechaFormateada = new Date(date).toLocaleString('es-MX', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    });
    
    const html = `<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Nota de Compra #${orderId}</title>
    <style>
        * { margin:0; padding:0; box-sizing:border-box; }
        body { font-family: 'Arial', 'Helvetica', sans-serif; background:#f5f5f5; }
        .container { max-width:650px; margin:0 auto; background:#ffffff; border-radius:16px; overflow:hidden; box-shadow:0 4px 20px rgba(0,0,0,0.08); }
        .header { background:linear-gradient(135deg,#facc15,#fbbf24); padding:28px 32px; text-align:center; border-bottom:4px solid #eab308; }
        .header h1 { font-size:28px; font-weight:800; color:#000000; letter-spacing:-0.5px; }
        .header .subtitle { font-size:14px; color:#4a4a4a; margin-top:4px; font-weight:500; }
        .header .badge { display:inline-block; background:#000000; color:#facc15; padding:4px 16px; border-radius:20px; font-size:12px; font-weight:700; margin-top:8px; letter-spacing:0.5px; }
        .body { padding:28px 32px; }
        .section { margin-bottom:24px; }
        .section-title { font-size:14px; font-weight:700; color:#6b7280; text-transform:uppercase; letter-spacing:0.5px; border-bottom:2px solid #f3f4f6; padding-bottom:8px; margin-bottom:12px; }
        .row { display:flex; justify-content:space-between; padding:6px 0; font-size:14px; }
        .row-label { color:#6b7280; }
        .row-value { font-weight:500; color:#1f2937; }
        .row-value.bold { font-weight:700; }
        .total-row { border-top:2px solid #facc15; padding-top:12px; margin-top:8px; }
        .total-row .row-value { font-size:20px; font-weight:800; color:#10b981; }
        table { width:100%; border-collapse:collapse; margin:8px 0; }
        table th { text-align:left; font-size:12px; color:#6b7280; text-transform:uppercase; font-weight:600; padding:8px 4px; border-bottom:2px solid #e5e7eb; }
        table td { padding:8px 4px; font-size:14px; border-bottom:1px solid #f3f4f6; }
        .legal { background:#fef9c3; border-left:4px solid #facc15; padding:12px 16px; border-radius:8px; margin:16px 0; font-size:13px; color:#4a4a4a; }
        .legal strong { color:#000000; }
        .footer { background:#111827; padding:24px 32px; text-align:center; color:#9ca3af; font-size:13px; }
        .footer a { color:#facc15; text-decoration:none; }
        .footer a:hover { text-decoration:underline; }
        .footer .company { color:#ffffff; font-weight:600; margin-bottom:4px; }
        .footer .contact { font-size:12px; margin-top:4px; }
        .badge-pagado { display:inline-block; background:#dcfce7; color:#166534; padding:2px 12px; border-radius:20px; font-size:12px; font-weight:600; }
        .info-grid { display:grid; grid-template-columns:1fr 1fr; gap:4px 16px; }
        @media (max-width:480px) { .info-grid { grid-template-columns:1fr; } .header { padding:20px; } .header h1 { font-size:22px; } .body { padding:20px; } }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>⭐ Bonü</h1>
            <div class="subtitle">Global Marketplace Enterprise</div>
            <div class="badge">NOTA DE COMPRA</div>
        </div>
        <div class="body">
            <div class="section">
                <div class="info-grid">
                    <div>
                        <div class="row">
                            <span class="row-label">Número:</span>
                            <span class="row-value bold">#${orderId}</span>
                        </div>
                        <div class="row">
                            <span class="row-label">Fecha:</span>
                            <span class="row-value">${fechaFormateada}</span>
                        </div>
                    </div>
                    <div>
                        <div class="row">
                            <span class="row-label">Estado:</span>
                            <span class="badge-pagado">${estado === 'pagado' ? '✅ Pagado' : estado}</span>
                        </div>
                        <div class="row">
                            <span class="row-label">Método de pago:</span>
                            <span class="row-value">${paymentMethod}</span>
                        </div>
                    </div>
                </div>
            </div>
            <div class="section">
                <div class="section-title">📋 Datos del Cliente</div>
                <div class="row"><span class="row-label">Nombre:</span><span class="row-value">${safeName}</span></div>
                <div class="row"><span class="row-label">Email:</span><span class="row-value">${sanitize(customerEmail)}</span></div>
                ${safePhone ? `<div class="row"><span class="row-label">Teléfono:</span><span class="row-value">${safePhone}</span></div>` : ''}
                ${safeAddress ? `<div class="row"><span class="row-label">Dirección:</span><span class="row-value">${safeAddress}</span></div>` : ''}
            </div>
            <div class="section">
                <div class="section-title">📦 Productos</div>
                <table>
                    <thead>
                        <tr>
                            <th>Producto</th>
                            <th style="text-align:center;">Cant.</th>
                            <th style="text-align:right;">Importe</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${itemsHtml}
                    </tbody>
                </table>
            </div>
            <div class="section">
                <div class="section-title">💰 Resumen de Pago</div>
                <div class="row"><span class="row-label">Subtotal:</span><span class="row-value">${formatCurrency(subtotal)}</span></div>
                ${envio > 0 ? `<div class="row"><span class="row-label">Envío:</span><span class="row-value">${formatCurrency(envio)}</span></div>` : `<div class="row"><span class="row-label">Envío:</span><span class="row-value" style="color:#10b981;">Gratis</span></div>`}
                ${descuento > 0 ? `<div class="row"><span class="row-label">Descuento:</span><span class="row-value" style="color:#ef4444;">-${formatCurrency(descuento)}</span></div>` : ''}
                ${cashbackUsado > 0 ? `<div class="row"><span class="row-label">Cashback usado:</span><span class="row-value" style="color:#3b82f6;">-${formatCurrency(cashbackUsado)}</span></div>` : ''}
                ${safeCupon ? `<div class="row"><span class="row-label">Cupón aplicado:</span><span class="row-value" style="color:#8b5cf6;">${safeCupon}</span></div>` : ''}
                <div class="row total-row">
                    <span class="row-label" style="font-weight:700;">TOTAL:</span>
                    <span class="row-value">${formatCurrency(total)}</span>
                </div>
            </div>
            ${requireInvoice && (safeRfc || safeRazonSocial) ? `
            <div class="section">
                <div class="section-title">📄 Datos de Facturación</div>
                ${safeRfc ? `<div class="row"><span class="row-label">RFC:</span><span class="row-value">${safeRfc}</span></div>` : ''}
                ${safeRazonSocial ? `<div class="row"><span class="row-label">Razón Social:</span><span class="row-value">${safeRazonSocial}</span></div>` : ''}
                ${safeRegimenFiscal ? `<div class="row"><span class="row-label">Régimen Fiscal:</span><span class="row-value">${safeRegimenFiscal}</span></div>` : ''}
                ${safeUsoCFDI ? `<div class="row"><span class="row-label">Uso CFDI:</span><span class="row-value">${safeUsoCFDI}</span></div>` : ''}
            </div>
            ` : ''}
            <div style="background:#fffbeb;border:1px solid #fde68a;border-left:4px solid #f59e0b;border-radius:10px;padding:16px 18px;margin:18px 0;">
                <p style="margin:0 0 6px 0;font-size:15px;font-weight:800;color:#111827;">🚚 ¿Cuándo llega mi pedido?</p>
                <p style="margin:0 0 8px 0;font-size:13.5px;color:#4a4a4a;line-height:1.6;">El tiempo de entrega es de <strong>7 a 20 días hábiles</strong> a partir de tu compra. Enviamos a todo México.</p>
                <p style="margin:0;font-size:14px;color:#166534;font-weight:700;">📅 Tu pedido llegaría entre el ${fMin} y el ${fMax}.</p>
                ${refsProv.length ? `<p style="margin:10px 0 0 0;font-size:12px;color:#6b7280;line-height:1.7;">Referencia del proveedor: ${refsProv.join(' &nbsp;·&nbsp; ')}. Estos plazos pueden variar por aduana, temporada o destino.</p>` : ''}
            </div>
            <div class="legal">
                <strong>⚠️ IMPORTANTE:</strong> Este documento es una <strong>NOTA DE COMPRA</strong> y <strong>NO tiene validez fiscal</strong>.<br>
                Para efectos fiscales, este comprobante no es un CFDI. Si requieres factura con validez fiscal, por favor contáctanos.
            </div>
            <div style="background:#f0fdf4;border-radius:8px;padding:14px 16px;margin:16px 0;border:1px solid #bbf7d0;">
                <p style="font-size:14px;color:#166534;font-weight:500;margin-bottom:4px;">📧 ¿Necesitas factura con validez fiscal?</p>
                <p style="font-size:13px;color:#4a4a4a;">Escríbenos a <strong>bonu.marketplace@gmail.com</strong> o llama al <strong>322 270 0732</strong> y te enviaremos tu factura CFDI.</p>
            </div>
            <div style="text-align:center;padding:10px 0 4px 0;border-top:1px solid #f3f4f6;margin-top:8px;">
                <p style="font-size:17px;font-weight:700;color:#1f2937;">${safeName ? `¡Gracias por tu compra, ${safeName}! ❤️` : '¡Gracias por tu compra! ❤️'}</p>
                <p style="font-size:13px;color:#6b7280;">Tu pedido ya está en proceso. Te avisaremos por correo en cada avance.</p>
            </div>
        </div>
        <div class="footer">
            <div class="company">⭐ Bonü Marketplace</div>
            <div>2da de Iztacihuatl #20, Col. El Popo, Atlixco, Puebla</div>
            <div class="contact">
                📧 bonu.marketplace@gmail.com &nbsp;|&nbsp; 📞 322 270 0732 &nbsp;|&nbsp; RFC: CAGJ791031159
            </div>
            <div style="margin-top:8px;font-size:11px;color:#6b7280;">
                © 2007-${new Date().getFullYear()} Bonü - Todos los derechos reservados
                <br>
                <a href="https://bonü.com" target="_blank">https://bonü.com</a>
            </div>
        </div>
    </div>
</body>
</html>`;
    
    const subject = `🎉 ¡Gracias por tu compra! - Nota de Compra #${orderId} - Bonü`;
    
    try {
        await Promise.race([
            emailTransporter.sendMail({
                from: `"Bonü Marketplace" <${process.env.EMAIL_USER}>`,
                to: customerEmail,
                subject: subject,
                html: html
            }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Email timeout')), 15000))
        ]);
        console.log(`📧 Nota de Compra enviada a ${customerEmail} - #${orderId}`);
        return true;
    } catch (error) {
        console.error('❌ Error enviando nota de compra:', error.message);
        return false;
    }
}

/* ========== FIREBASE ADMIN ========== */
if (!admin.apps.length) {
    try {
        if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
            admin.initializeApp({
                credential: admin.credential.cert({
                    projectId: process.env.FIREBASE_PROJECT_ID,
                    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
                    privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
                })
            });
            console.log('✅ Firebase Admin inicializado');
        } else {
            console.error('❌ Faltan credenciales de Firebase en variables de entorno');
        }
    } catch (error) {
        console.error('❌ Error Firebase:', error.message);
    }
}
const firestore = admin.apps.length ? admin.firestore() : null;
if (!firestore) console.error('❌ CRÍTICO: Firestore no disponible');

/* ========== MIDDLEWARE AUTH ========== */
async function verificarAdmin(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, error: 'No autorizado: token requerido' });
    }
    const idToken = authHeader.split('Bearer ')[1];
    try {
        const decoded = await admin.auth().verifyIdToken(idToken);
        
        let esAdmin = decoded.admin === true;
        if (!esAdmin && firestore) {
            const adminDoc = await firestore.collection('admins').doc(decoded.uid).get();
            esAdmin = adminDoc.exists;
        }
        
        if (!esAdmin) {
            console.warn(`⚠️ Intento de acceso admin rechazado: ${decoded.email}`);
            return res.status(403).json({ success: false, error: 'Acceso denegado: se requiere rol admin' });
        }
        
        req.user = decoded;
        next();
    } catch (error) {
        console.error('❌ Token inválido:', error.message);
        return res.status(401).json({ success: false, error: 'Token inválido o expirado' });
    }
}

async function verificarAuthOpcional(req, res, next) {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
        try {
            const idToken = authHeader.split('Bearer ')[1];
            req.user = await admin.auth().verifyIdToken(idToken);
        } catch (e) {
            req.user = null;
        }
    }
    next();
}

/* ============================================================
   ========== SAGA 4 · MOTOR DE PRECIOS + CASHBACK v10 ==========
   Reglas de negocio (definidas por el dueño de Bonü):
   · Cashback base 5% en TODAS las compras.
   · 10% si el total supera $45,000 MXN y TODOS los productos
     van en cantidades de 6 piezas o más.
   · 15% si el total supera $60,000 MXN.
   · 7%, 8%, 10%, 12%, 15%, 18% y 20%: promos por producto
     (campo cashbackPromo en el documento del producto) que el
     admin publica cuando decida; se aplican línea por línea
     cuando son mayores al nivel del carrito. Tope: 20%.
   · El precio de venta se calcula para que DESPUÉS de regalar
     el cashback quede la ganancia elegida sobre el costo:
       precio = (costo + envío) × (1 + margen%) / (1 − cashback%)
   ============================================================ */
const LISTA_MARGENES = [5, 10, 15, 20, 25, 30, 35, 40, 50, 60, 65, 70, 75, 80, 85, 90, 95, 100, 110, 120];
const LISTA_CASHBACK = [5, 7, 8, 10, 12, 15, 18, 20];
const CASHBACK_BASE = 5;
const CASHBACK_MAX_PRODUCTO = 20;
const UMBRAL_CASHBACK_10 = 45000;
const UMBRAL_CASHBACK_15 = 60000;
const QTY_MIN_CASHBACK_10 = 6;

/* Config editable guardada en Firestore (config/precios); valores por defecto si no existe */
const CONFIG_PRECIOS_DEFAULT = { margenDefault: 40, cashbackDefault: 5, descMayoreo6: 10 };
let configPrecios = { ...CONFIG_PRECIOS_DEFAULT };

async function cargarConfigPrecios() {
    if (!firestore) return configPrecios;
    try {
        const docCfg = await firestore.collection('config').doc('precios').get();
        if (docCfg.exists) {
            const d = docCfg.data();
            configPrecios = {
                margenDefault: LISTA_MARGENES.includes(d.margenDefault) ? d.margenDefault : CONFIG_PRECIOS_DEFAULT.margenDefault,
                cashbackDefault: LISTA_CASHBACK.includes(d.cashbackDefault) ? d.cashbackDefault : CONFIG_PRECIOS_DEFAULT.cashbackDefault,
                descMayoreo6: (typeof d.descMayoreo6 === 'number' && d.descMayoreo6 >= 0 && d.descMayoreo6 <= 50) ? d.descMayoreo6 : CONFIG_PRECIOS_DEFAULT.descMayoreo6
            };
        }
    } catch (e) {
        console.error('⚠️ No pude leer config/precios (uso valores por defecto):', e.message);
    }
    return configPrecios;
}

/* Redondeo comercial: termina en .99 y NUNCA queda por debajo del cálculo */
function redondeo99(x) {
    if (!Number.isFinite(x) || x <= 0) return 0;
    let p = Math.floor(x) + 0.99;
    if (p < x - 1e-9) p += 1;
    return Math.round(p * 100) / 100;
}

/* Motor principal: precio de venta que deja la ganancia elegida DESPUÉS del cashback */
function calcularPrecioVenta({ costo, envio = 0, margen, cashback = CASHBACK_BASE, descMayoreo6 = null }) {
    const dm = (typeof descMayoreo6 === 'number' && descMayoreo6 >= 0 && descMayoreo6 <= 50) ? descMayoreo6 : configPrecios.descMayoreo6;
    const costoTotal = (parseFloat(costo) || 0) + (parseFloat(envio) || 0);
    const m = Math.max(0, parseFloat(margen) || 0);
    const cb = Math.min(CASHBACK_MAX_PRODUCTO, Math.max(0, parseFloat(cashback) || CASHBACK_BASE));
    const netoDeseado = costoTotal * (1 + m / 100);                 // lo que quiero recibir neto por pieza
    const precioFinal = redondeo99(netoDeseado / (1 - cb / 100));   // precio que anula el costo del cashback
    const precio6 = redondeo99(precioFinal * 6 * (1 - dm / 100));   // paquete 6 piezas con desc. mayoreo
    const gananciaReal = Math.round((precioFinal * (1 - cb / 100) - costoTotal) * 100) / 100;
    return {
        costo: Math.round(costoTotal * 100) / 100,
        margen: m,
        cashback: cb,
        descMayoreo6: dm,
        precioFinal,
        precio6,
        gananciaRealPorPieza: gananciaReal,
        margenRealSobrePrecio: precioFinal > 0 ? Math.round(gananciaReal / precioFinal * 1000) / 10 : 0
    };
}

/* Tabla comparativa: el mismo costo a TODOS los márgenes de la lista fija */
function tablaPreciosPorMargen({ costo, envio = 0, cashback = CASHBACK_BASE, descMayoreo6 = null }) {
    return LISTA_MARGENES.map(m => {
        const r = calcularPrecioVenta({ costo, envio, margen: m, cashback, descMayoreo6 });
        return { margen: m, precioFinal: r.precioFinal, precio6: r.precio6, gananciaRealPorPieza: r.gananciaRealPorPieza };
    });
}

/* Nivel de cashback de un carrito según las reglas del dueño */
function nivelCashbackCarrito(items, totalCompra) {
    const total = Math.max(parseFloat(totalCompra) || 0, 0);
    let pct = CASHBACK_BASE, nivel = 'base_5';
    const todasQty6 = Array.isArray(items) && items.length > 0 && items.every(i => (parseInt(i.cantidad) || 0) >= QTY_MIN_CASHBACK_10);
    if (total > UMBRAL_CASHBACK_15) { pct = 15; nivel = 'total_mayor_60000'; }
    else if (total > UMBRAL_CASHBACK_10 && todasQty6) { pct = 10; nivel = 'total_mayor_45000_y_6piezas'; }
    return { pct, nivel, todasQty6, total };
}

/* Cashback total de una orden: nivel del carrito, o el promo del producto si es mayor (línea por línea) */
function calcularCashbackOrden(items, totalCompra) {
    const { pct: pctNivel, nivel } = nivelCashbackCarrito(items, totalCompra);
    let monto = 0;
    const lineas = [];
    for (const i of (Array.isArray(items) ? items : [])) {
        const baseLinea = (parseFloat(i.precioReal) || 0) * (parseInt(i.cantidad) || 0);
        const promo = Math.min(CASHBACK_MAX_PRODUCTO, Math.max(0, parseFloat(i.cashbackPromo) || 0));
        /* [FLASH-MARGEN50 v9.3] línea Flash/sinCashback: NO gana cashback ni aunque
           el carrito alcance el nivel 10% o 15% (regla del dueño para FLASH) */
        const pctLinea = i.sinCashback ? 0 : Math.max(pctNivel, promo);
        const montoLinea = baseLinea * pctLinea / 100;
        monto += montoLinea;
        lineas.push({ id: i.id, nombre: i.nombre || '', pct: pctLinea, monto: Math.round(montoLinea * 100) / 100 });
    }
    return {
        porcentajeNivel: pctNivel,
        nivel,
        monto: Math.round(monto * 100) / 100,
        lineas
    };
}
cargarConfigPrecios(); // precarga inicial (no bloquea el arranque)

/* ========== VARIABLES DE ENTORNO ========== */
const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
const STRIPE_WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
const MERCADO_PAGO_ACCESS_TOKEN = (process.env.MERCADO_PAGO_ACCESS_TOKEN || '').trim();
const BONUPAY_ACCESS_TOKEN = (process.env.BONUPAY_ACCESS_TOKEN || '').trim();
const PAYPAL_CLIENT_ID = (process.env.PAYPAL_CLIENT_ID || '').trim();
const PAYPAL_CLIENT_SECRET = (process.env.PAYPAL_CLIENT_SECRET || '').trim();
const PAYPAL_MODE = process.env.PAYPAL_MODE || 'live';
const CJ_API_KEY = process.env.CJ_API_KEY;
const CJ_API_URL = 'https://developers.cjdropshipping.com/api2.0/v1';
const TVCMALL_API_URL = process.env.TVCMALL_API_URL || 'https://api.tvcmall.com/v1';
const TVCMALL_API_KEY = process.env.TVCMALL_API_KEY;
const TVCMALL_API_SECRET = process.env.TVCMALL_API_SECRET;
const SUNSKY_API_URL = process.env.SUNSKY_API_URL || 'https://api.sunsky-online.com';
const SUNSKY_API_KEY = process.env.SUNSKY_API_KEY;
const SUNSKY_API_SECRET = process.env.SUNSKY_API_SECRET;

// ===== CLOUDINARY (NUEVO) =====
const cloudinary = require('cloudinary').v2;
const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME;
const CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY;
const CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET;

if (CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET) {
    cloudinary.config({
        cloud_name: CLOUDINARY_CLOUD_NAME,
        api_key: CLOUDINARY_API_KEY,
        api_secret: CLOUDINARY_API_SECRET
    });
    console.log('✅ Cloudinary configurado');
} else {
    console.log('⚠️ Cloudinary no configurado (opcional)');
}
/* ========== CORS ========== */
const allowedOrigins = [
    'http://localhost:5500', 
    'http://localhost:3000',
    'http://localhost:8080',
    'https://bonumktp.web.app', 
    'https://bonumktp.firebaseapp.com',
    'https://xn--bon-joa.com',
    'https://www.xn--bon-joa.com',
    process.env.FRONTEND_URL
].filter(Boolean);

app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) {
            return callback(null, true);
        }
        if (NODE_ENV === 'production') {
            console.warn(`🚫 CORS bloqueado en producción: ${origin}`);
            return callback(new Error('Origen no permitido por CORS'));
        }
        console.log(`⚠️ CORS permitido en desarrollo: ${origin}`);
        return callback(null, true);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'CJ-Access-Token']
}));

app.use('/api/webhook/stripe', express.raw({ type: 'application/json' }));
app.use('/api/webhook/mercadopago', express.raw({ type: 'application/json' }));
app.use('/api/webhook/bonupay', express.raw({ type: 'application/json' }));
app.use('/api/webhook/paypal', express.raw({ type: 'application/json' }));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

/* ========== [OCULTAR-PROV 2026-12-10] EL PROVEEDOR NO SE MENCIONA EN PÚBLICO ==========
   Alberto manda: el cliente NUNCA debe ver de dónde salen los productos (ni en la
   tienda, ni en el código fuente, ni en la API). Tres capas:
   1) Rutas neutras: el frontend llama /api/prov-a/* y /api/admin/prov-b/* y aquí se
      reescriben a las rutas internas reales (las viejas siguen vivas para el CLI).
   2) API pública limpia: /api/products y /api/products/:id quitan costos, SKUs y
      referencias del proveedor SIEMPRE que la petición no sea del admin.
   3) Datos: el endpoint /api/admin/ocultar-interno mueve los campos del proveedor de
      cada documento público a la colección PRIVADA 'productos_priv' (solo el servidor
      la lee) y deja en el doc público proveedor='Bonü' + un refHash (no reversible)
      para que el panel no duplique productos. Nada de esto cambia los pedidos:
      el pedido automático lee la colección privada. */
const PROV_INT = { '/api/prov-a/': '/api/cj/', '/api/admin/prov-b/': '/api/admin/aliexpress/' };
const PROV_INT_EXACTO = {
    '/admin-prov-a-estado': '/admin-cj-estado',
    '/admin-prov-a-mapear-sku': '/admin-cj-mapear-sku',
    '/admin-prov-a-mapear': '/admin-cj-mapear',
    '/admin-prov-a-pendientes': '/admin-cj-pendientes',
    '/admin-prov-b-buscar': '/admin-aliexpress-buscar'
};
app.use((req, res, next) => {
    try {
        const u = req.url;
        if (PROV_INT_EXACTO[u]) { req.url = PROV_INT_EXACTO[u]; return next(); }
        for (const [neutra, interna] of Object.entries(PROV_INT)) {
            if (u.indexOf(neutra) === 0) { req.url = interna + u.slice(neutra.length); return next(); }
        }
    } catch (eRw) { /* seguir normal */ }
    next();
});

const CAMPOS_PROV_PRIV = ['cjPid', 'cjSku', 'cjSkuDefault', 'cjVidDefault', 'cjVariantes',
    'cjMapeo', 'cjMapeoFecha', 'cjError', 'costoCJ', 'importedFromCJ', 'precioProveedor', 'margen'];

/* hash no reversible de un pid (djb2): sirve para que el panel no duplique productos
   sin guardar el id del proveedor en el documento público */
function hashRefPid(s) {
    let h = 5381;
    const t = String(s || '');
    for (let i = 0; i < t.length; i++) { h = ((h << 5) + h + t.charCodeAt(i)) | 0; }
    return 'p' + (h >>> 0).toString(36);
}

function limpiarProductoPublico(p) {
    if (!p || typeof p !== 'object') return p;
    const c = Object.assign({}, p);
    for (const k of CAMPOS_PROV_PRIV) delete c[k];
    c.proveedor = 'Bonü';
    return c;
}

/* ¿la petición viene de un admin (sesión Bonü Admin con Bearer)? */
async function esAdminReq(req) {
    try {
        const h = req.get('authorization') || '';
        if (!h.startsWith('Bearer ')) return false;
        const decoded = await admin.auth().verifyIdToken(h.split('Bearer ')[1]);
        let esAdmin = decoded.admin === true;
        if (!esAdmin && firestore) {
            const ad = await firestore.collection('admins').doc(decoded.uid).get();
            esAdmin = ad.exists;
        }
        return esAdmin;
    } catch (eAd) { return false; }
}

/* datos privados del producto (costo, SKU y variante del proveedor) */
async function leePriv(id) {
    try {
        const d = await firestore.collection('productos_priv').doc(String(id)).get();
        return d.exists ? (d.data() || {}) : {};
    } catch (ePriv) { return {}; }
}

/* ========== CATEGORÍAS ==========
   [LIMPIEZA 2026-12-11] ANTECEDENTE PERMANENTE (regla de la casa de Alberto):
   esta lista es AHORA LA MISMA lista oficial de la tienda (la del frontend,
   incluida «Equipo de gym»). NINGÚN endpoint del backend puede publicar un
   producto con una categoría que no esté aquí: normalizarCategoriaOficial()
   corrige o clasifica antes de guardar. Antes esta lista tenía categorías
   distintas a la tienda («Belleza», «Calzado de Hombre», «Mascotas y
   accesorios»…) y por eso había productos en categorías que no existían. */
const CATEGORIAS = [
    'Ropa de hombre', 'Accesorios para hombre', 'Ropa de mujer', 'Accesorios de mujer',
    'Bolsas', 'General', 'Tecnología', 'Ropa de niños', 'Joyería y relojes',
    'Calzado de mujer', 'Calzado de hombre', 'Ropa de gym', 'Equipo de gym',
    'Celulares y Accesorios', 'Hogar y jardín', 'Gadgets y bocinas', 'Juguetes',
    'Tablets y laptops', 'Consolas y videojuegos', 'Lentes y gorras',
    'Belleza y maquillajes', 'Electrodomésticos', 'Accesorios para auto', 'Herramientas',
    'Libros y cursos', 'Accesorios para mascotas', 'Suplementos', 'Cremas faciales',
    'Cremas corporales', 'Fajas', 'Salud', 'Perfumes', 'Lociones', 'Lentes',
    'Peluches', 'Luces y lámparas', 'Gadgets de cocina', 'Papelería y oficina',
    'Muebles de oficina', 'Muebles de casa', 'Blancos y almohadas'
];
/* mapa de categorías viejas que el backend usaba antes (quedan corregidas) */
const MAPA_CATEGORIAS_VIEJAS = {
    'calzado de hombre': 'Calzado de hombre',
    'mascotas y accesorios': 'Accesorios para mascotas',
    'herramientas y accesorios de auto': 'Herramientas',
    'equipo de gimnasio': 'Equipo de gym',
    'ropa deportiva': 'Ropa de gym',
    'accesorios para el hogar': 'Hogar y jardín'
};
function llaveSinAcentos(s) {
    return String(s || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}
/* Clasificador por palabras: SIEMPRE devuelve una categoría oficial. */
function clasificarCategoria(nombre, descripcion) {
    const t = ' ' + llaveSinAcentos(nombre + ' ' + (descripcion || '')) + ' ';
    const tiene = (re) => re.test(t);
    /* [V9.9.5] CASOS TRAMPA que las reglas generales confundían (bug real detectado
       por el test del agente): "pantalla" contenía "pantal" y mandaba freidoras con
       pantalla a Ropa de mujer; "laptop" contenía "top " y "automatic" contenía
       "auto"; "ring light" caía en Joyería por "ring". Se deciden ANTES. */
    if (tiene(/laptop|notebook|desktop|netbook|macbook/)) {
        /* [V9.9.5] una MOCHILA para laptop es una bolsa, no una laptop */
        if (tiene(/backpack|mochila|\bbag\b|bolsa|maleta|sleeve|estuche|\bcase\b|cubo organizador/)) return 'Bolsas';
        return 'Tablets y laptops';
    }
    /* [V9.9.5] la freidora de aire con "pantalla LED" no es una lámpara */
    if (tiene(/freidora|fritadeira|air fryer/)) return 'Gadgets de cocina';
    if (tiene(/ring light|luz anillo|anillo de luz|pendant light|pendant lamp|chandelier|ceiling light|candil/)) return 'Luces y lámparas';
    if (tiene(/exercise bike|spinning bike|stationary bike|fitness bike|bicicleta estatica|bici estatica/)) return 'Equipo de gym';
    /* [V9.9.5] Fajas tenía categoría oficial pero NINGUNA regla la devolvía */
    if (tiene(/faja|moldeadora|cinturilla|waist trainer|shapewear|body shaper|moldeadora corporal/)) return 'Fajas';
    if (tiene(/shoe|sneaker|sandal|slipper|boot|heel|zapato|botas|tenis de/)) {
        if (tiene(/kid|child|nin|baby|bebe|toddler|boys|girls/)) return 'Ropa de niños';
        if (tiene(/women|woman|mujer|dam[ae]|ladies/)) return 'Calzado de mujer';
        if (tiene(/men |man |hombre/)) return 'Calzado de hombre';
        return 'Calzado de mujer';
    }
    if (tiene(/watch|reloj|earring|arete|necklace|bracelet|pulsera|ring|anillo|jewel|joyer|pendant/)) return 'Joyería y relojes';
    if (tiene(/dress|vestido|shirt|camisa|blouse|blusa|pants|pantalon|jeans|hoodie|sudadera|jacket|chaqueta|coat|abrigo|skirt|falda|shorts|swimsuit|bra |lingerie|pajama|pijama|underwear|polo|cardigan|jumpsuit|bodysuit|leggings|\btop\b/)) {
        if (tiene(/kid|child|nin|baby|bebe|toddler|boys|girls/)) return 'Ropa de niños';
        /* [V9.9.5] género explícito gana a "deportivo": el pantalón deportivo de
           hombre era mandado a Ropa de gym por la palabra "deportivo" */
        if (tiene(/women|woman|mujer|dam[ae]|ladies|girl/)) return 'Ropa de mujer';
        if (tiene(/men |man |hombre|boy/)) return 'Ropa de hombre';
        if (tiene(/gym|fitness|sport|deportiv|yoga|training|running|compresi/)) return 'Ropa de gym';
        return 'Ropa de mujer';
    }
    if (tiene(/toy|juguete|lego|puzzle|rompecabezas|doll|munec|\brc\b|control remot|kite|water gun/)) { if (tiene(/\bdogs?\b|\bcats?\b|\bpet\b|perro|gato|mascota/)) return 'Accesorios para mascotas'; return 'Juguetes'; }
    if (tiene(/\bpet\b|\bdogs?\b|\bcats?\b|perro|gato|mascota|hamster|acuario/)) return 'Accesorios para mascotas';
    if (tiene(/lipstick|labial|makeup|maquillaje|cosmetic|serum|facial|hair|cabello|shampoo|perfume|locion|skin care|crema/)) return 'Belleza y maquillajes';
    if (tiene(/supplement|suplemento|vitamin|vitamina|protein|proteina|collagen|colageno|gummies|capsule/)) return 'Suplementos';
    if (tiene(/lamp|lampara|night light|\blight\b|\bled\b|tira led|foco|bombilla|luz|candel|velador/)) return 'Luces y lámparas';
    if (tiene(/kitchen|cocina|blender|licuadora|coffee|cafe|cook|olla|sarten|knife|cuchillo|air fryer|freidora|fritadeira|cafetera|vajilla|cubiertos/)) return 'Gadgets de cocina';
    if (tiene(/backpack|mochila|bag|bolsa|handbag|cartera|wallet|billetera|luggage|maleta/)) return 'Bolsas';
    if (tiene(/tool|herramient|drill|taladro|screw|tornill|wrench|multimetro|measure|medidor/)) return 'Herramientas';
    if (tiene(/\bcars?\b|\bauto\b|vehicle|vehiculo|motorcycle|motocicleta|\bbike\b|biciclet|\btire\b|llanta/)) return 'Accesorios para auto';
    if (tiene(/plant|planta|garden|jardin|seed|semilla|maceta|hogar|cleaning|limpieza|storage|organizador|estante|repisa|\bshelf\b|shelving|\bhook\b|ganchos/)) return 'Hogar y jardín';
    if (tiene(/gym|fitness|dumbbell|mancuern|yoga mat|resistance|ab roller|tumbler|shaker|munecuera|wrist/)) return 'Equipo de gym';
    if (tiene(/phone|celular|iphone|samsung|xiaomi|charger|cargador|power bank|cable usb|soporte celular/)) return 'Celulares y Accesorios';
    if (tiene(/tablet|laptop|notebook|computad|macbook|ipad/)) return 'Tablets y laptops';
    if (tiene(/ps4|ps5|playstation|xbox|nintendo|gamepad|joystick|consola|controller/)) return 'Consolas y videojuegos';
    if (tiene(/speaker|bocina|headphone|headset|earphone|audifono|bluetooth|drone|dron|projector|proyector|camera|camara/)) return 'Gadgets y bocinas';
    if (tiene(/health|salud|massager|masajeador|medical|medico|therapy|terapia|postura/)) return 'Salud';
    return 'General';
}
/* [LIMPIEZA 2026-12-11] Único punto de verdad para categorías al publicar:
   si la categoría ya es oficial se respeta; si no, primero se clasifica por
   palabras (reconoce el producto); si el clasificador no puede y la categoría
   vieja está en el mapa, usa el mapa. SIEMPRE devuelve una categoría oficial. */
function normalizarCategoriaOficial(categoria, nombre, descripcion) {
    const cat = String(categoria || '').trim();
    if (CATEGORIAS.indexOf(cat) !== -1) return cat;
    const lk = llaveSinAcentos(cat);
    const clasif = clasificarCategoria(nombre, descripcion + ' ' + cat);
    if (clasif !== 'General') return clasif;
    if (MAPA_CATEGORIAS_VIEJAS[lk]) return MAPA_CATEGORIAS_VIEJAS[lk];
    return 'General';
}

/* [LIMPIEZA 2026-12-11] ANTI-REPETIDOS (regla de la casa): jamás publicar un SKU
   que ya existe en la tienda. Por esto había productos repetidos en la página. */
async function skuYaExiste(sku) {
    if (!sku || !firestore) return false;
    try {
        const q = await firestore.collection('productos').where('sku', '==', String(sku)).limit(1).get();
        return !q.empty;
    } catch (eS) {
        /* [V9.9.2] si no puedo verificar por cuota agotada, trato el SKU como
           existente: mejor saltar un producto que publicar duplicado */
        if (/RESOURCE_EXHAUSTED|Quota/i.test(String((eS && eS.code) || eS))) return true;
        return false;
    }
}

const generarId = () => `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

/* ========== STRIPE ========== */
const Stripe = require('stripe');
let stripe = null;
if (STRIPE_SECRET_KEY) { 
    stripe = new Stripe(STRIPE_SECRET_KEY); 
    console.log('✅ Stripe configurado'); 
}

app.post('/api/payments/stripe/create-intent', paymentLimiter, async (req, res) => {
    if (!stripe) return res.status(500).json({ success: false, error: 'Stripe no configurado' });
    const { checkoutToken, customerEmail } = req.body;
    
    if (!checkoutToken) {
        return res.status(400).json({ success: false, error: 'Token de checkout requerido' });
    }
    
    try {
        const tokenDoc = await firestore.collection('checkoutTokens').doc(checkoutToken).get();
        if (!tokenDoc.exists) {
            return res.status(400).json({ success: false, error: 'Token inválido' });
        }
        
        const tokenData = tokenDoc.data();
        
        if (tokenData.exp < Date.now()) {
            return res.status(400).json({ success: false, error: 'Token expirado' });
        }
        
        const amount = tokenData.total;
        
        if (!amount || amount <= 0) {
            return res.status(400).json({ success: false, error: 'Monto inválido' });
        }
        
        const paymentIntent = await stripe.paymentIntents.create({
            amount: Math.round(amount * 100),
            currency: 'mxn',
            metadata: { checkoutToken },
            receipt_email: customerEmail || tokenData.customerEmail,
                       statement_descriptor_suffix: 'Bonu',
            description: `Pedido Bonü - ${checkoutToken.substring(0, 8)}`
        });
        
        console.log(`✅ Stripe PaymentIntent creado: ${paymentIntent.id} - $${amount} MXN`);
        
        res.json({ 
            success: true, 
            clientSecret: paymentIntent.client_secret, 
            paymentIntentId: paymentIntent.id 
        });
    } catch (error) {
        console.error('❌ Error Stripe:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

/* ========== MERCADO PAGO ========== */
const MERCADO_PAGO_API_URL = 'https://api.mercadopago.com/v1';

app.post('/api/payments/mercadopago/create-payment', paymentLimiter, async (req, res) => {
    if (!MERCADO_PAGO_ACCESS_TOKEN) {
        return res.status(500).json({ success: false, error: 'Mercado Pago no configurado' });
    }
    
    const { checkoutToken, payer, cardToken, paymentMethodId } = req.body;
    
    if (!checkoutToken || !cardToken) {
        return res.status(400).json({ success: false, error: 'Token de checkout y token de tarjeta requeridos' });
    }
    
    try {
        const tokenDoc = await firestore.collection('checkoutTokens').doc(checkoutToken).get();
        if (!tokenDoc.exists || tokenDoc.data().exp < Date.now()) {
            return res.status(400).json({ success: false, error: 'Token inválido o expirado' });
        }
        
        const tokenData = tokenDoc.data();
        const total = tokenData.total;
        
        const paymentData = {
            transaction_amount: parseFloat(total.toFixed(2)),
            token: cardToken,
            description: `Compra Bonü - ${checkoutToken.substring(0, 8)}`,
            installments: 1,
            payment_method_id: paymentMethodId || 'visa',
            payer: {
                email: payer?.email || tokenData.customerEmail || 'cliente@bonu.com',
                
            },
            external_reference: checkoutToken,
            metadata: {
                checkoutToken: checkoutToken,
                orderId: `ORD-${Date.now()}`
            }
        };
        
        console.log('📤 Creando pago en MP (Checkout API - MercadoPago):', JSON.stringify(paymentData, null, 2));
        
        const response = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${MERCADO_PAGO_ACCESS_TOKEN}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': checkoutToken
            },
            body: JSON.stringify(paymentData)
        });
        
        const data = await response.json();
        console.log('📥 Respuesta MP (Checkout API - MercadoPago):', JSON.stringify(data, null, 2));
        
        if (data.id && data.status === 'approved') {
            const result = await finalizarOrden(checkoutToken, 'MercadoPago', data.id, data.payer?.email);
            res.json({
                success: true,
                paymentId: data.id,
                status: data.status,
                orderId: result.orderId,
                paymentMethod: data.payment_method_id
            });
        } else if (data.id && (data.status === 'in_process' || data.status === 'pending')) {
            res.json({
                success: true,
                paymentId: data.id,
                status: data.status,
                message: 'Pago en proceso. Recibirás confirmación por correo.',
                paymentMethod: data.payment_method_id
            });
        } else {
            console.error('❌ Error MP (Checkout API - MercadoPago):', data);
            res.status(400).json({
                success: false,
                error: data.message || 'Error al procesar el pago',
                details: data
            });
        }
    } catch (error) {
        console.error('❌ Error en Checkout API (MercadoPago):', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/payments/bonupay/create-payment', paymentLimiter, async (req, res) => {
    if (!BONUPAY_ACCESS_TOKEN && !MERCADO_PAGO_ACCESS_TOKEN) {
        return res.status(500).json({ success: false, error: 'BonuPay no configurado' });
    }
    
    const accessToken = BONUPAY_ACCESS_TOKEN || MERCADO_PAGO_ACCESS_TOKEN;
    const { checkoutToken, payer, cardToken, paymentMethodId } = req.body;
    
    if (!checkoutToken || !cardToken) {
        return res.status(400).json({ success: false, error: 'Token de checkout y token de tarjeta requeridos' });
    }
    
    try {
        const tokenDoc = await firestore.collection('checkoutTokens').doc(checkoutToken).get();
        if (!tokenDoc.exists || tokenDoc.data().exp < Date.now()) {
            return res.status(400).json({ success: false, error: 'Token inválido o expirado' });
        }
        
        const tokenData = tokenDoc.data();
        const total = tokenData.total;
        
        const paymentData = {
            transaction_amount: parseFloat(total.toFixed(2)),
            token: cardToken,
            description: `Compra Bonü - ${checkoutToken.substring(0, 8)}`,
            installments: 1,
            payment_method_id: paymentMethodId || 'visa',
            payer: {
                email: payer?.email || tokenData.customerEmail || 'cliente@bonu.com',
                
            },
            external_reference: checkoutToken,
            metadata: {
                checkoutToken: checkoutToken,
                orderId: `ORD-${Date.now()}`
            }
        };
        
        console.log('📤 Creando pago en MP (Checkout API - BonuPay):', JSON.stringify(paymentData, null, 2));
        
        const response = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': checkoutToken
            },
            body: JSON.stringify(paymentData)
        });
        
        const data = await response.json();
        console.log('📥 Respuesta MP (Checkout API - BonuPay):', JSON.stringify(data, null, 2));
        
        if (data.id && data.status === 'approved') {
            const result = await finalizarOrden(checkoutToken, 'BonuPay', data.id, data.payer?.email);
            res.json({
                success: true,
                paymentId: data.id,
                status: data.status,
                orderId: result.orderId,
                paymentMethod: data.payment_method_id
            });
        } else if (data.id && (data.status === 'in_process' || data.status === 'pending')) {
            res.json({
                success: true,
                paymentId: data.id,
                status: data.status,
                message: 'Pago en proceso. Recibirás confirmación por correo.',
                paymentMethod: data.payment_method_id
            });
        } else {
            console.error('❌ Error MP (Checkout API - BonuPay):', data);
            res.status(400).json({
                success: false,
                error: data.message || 'Error al procesar el pago',
                details: data
            });
        }
    } catch (error) {
        console.error('❌ Error en Checkout API (BonuPay):', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/payments/mercadopago/capture', paymentLimiter, async (req, res) => {
    const { paymentId, checkoutToken } = req.body;
    
    if (!paymentId || !checkoutToken) {
        return res.status(400).json({ success: false, error: 'paymentId y checkoutToken requeridos' });
    }
    
    if (!MERCADO_PAGO_ACCESS_TOKEN) {
        return res.status(500).json({ success: false, error: 'Mercado Pago no configurado' });
    }
    
    try {
        const paymentResponse = await fetch(`${MERCADO_PAGO_API_URL}/payments/${paymentId}`, {
            headers: { 'Authorization': `Bearer ${MERCADO_PAGO_ACCESS_TOKEN}` }
        });
        
        const payment = await paymentResponse.json();
        
        if (payment.status !== 'approved') {
            console.warn(`⚠️ Pago MP no aprobado: ${paymentId} - Status: ${payment.status}`);
            return res.status(400).json({ 
                success: false, 
                error: `Pago no aprobado. Status: ${payment.status}` 
            });
        }
        
        if (payment.external_reference !== checkoutToken) {
            console.error(`🚫 MP external_reference no coincide: ${payment.external_reference} vs ${checkoutToken}`);
            return res.status(400).json({ success: false, error: 'Referencia de pago no coincide' });
        }
        
        const tokenDoc = await firestore.collection('checkoutTokens').doc(checkoutToken).get();
        if (!tokenDoc.exists) {
            return res.status(400).json({ success: false, error: 'Token no encontrado' });
        }
        
        const tokenData = tokenDoc.data();
        if (Math.abs(payment.transaction_amount - tokenData.total) > 0.01) {
            console.error(`🚫 MP monto no coincide: ${payment.transaction_amount} vs ${tokenData.total}`);
            return res.status(400).json({ success: false, error: 'Monto no coincide' });
        }
        
        const result = await finalizarOrden(checkoutToken, 'MercadoPago', paymentId, payment.payer?.email);
        
        console.log(`✅ Orden creada desde MP capture: ${result.orderId}`);
        
        res.json({ 
            success: true, 
            orderId: result.orderId,
            paymentStatus: payment.status
        });
    } catch (error) {
        console.error('❌ Error capturando MP:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/payments/bonupay/capture', paymentLimiter, async (req, res) => {
    const { paymentId, checkoutToken } = req.body;
    
    if (!paymentId || !checkoutToken) {
        return res.status(400).json({ success: false, error: 'paymentId y checkoutToken requeridos' });
    }
    
    const accessToken = BONUPAY_ACCESS_TOKEN || MERCADO_PAGO_ACCESS_TOKEN;
    if (!accessToken) {
        return res.status(500).json({ success: false, error: 'BonuPay no configurado' });
    }
    
    try {
        const paymentResponse = await fetch(`${MERCADO_PAGO_API_URL}/payments/${paymentId}`, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
        });
        
        const payment = await paymentResponse.json();
        
        if (payment.status !== 'approved') {
            return res.status(400).json({ success: false, error: `Pago no aprobado. Status: ${payment.status}` });
        }
        
        if (payment.external_reference !== checkoutToken) {
            return res.status(400).json({ success: false, error: 'Referencia no coincide' });
        }
        
        const tokenDoc = await firestore.collection('checkoutTokens').doc(checkoutToken).get();
        if (!tokenDoc.exists) {
            return res.status(400).json({ success: false, error: 'Token no encontrado' });
        }
        
        const tokenData = tokenDoc.data();
        if (Math.abs(payment.transaction_amount - tokenData.total) > 0.01) {
            return res.status(400).json({ success: false, error: 'Monto no coincide' });
        }
        
        const result = await finalizarOrden(checkoutToken, 'BonuPay', paymentId, payment.payer?.email);
        
        res.json({ success: true, orderId: result.orderId, paymentStatus: payment.status });
    } catch (error) {
        console.error('❌ Error capturando BonuPay:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

/* ========== PAYPAL ========== */
const PAYPAL_API_URL = PAYPAL_MODE === 'sandbox' 
    ? 'https://api-m.sandbox.paypal.com' 
    : 'https://api-m.paypal.com';

async function getPayPalAccessToken() {
    if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
        throw new Error('PayPal no configurado');
    }
    
    const auth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64');
    const response = await fetch(`${PAYPAL_API_URL}/v1/oauth2/token`, {
        method: 'POST',
        headers: { 
            'Authorization': `Basic ${auth}`, 
            'Content-Type': 'application/x-www-form-urlencoded' 
        },
        body: 'grant_type=client_credentials'
    });
    
    const data = await response.json();
    if (!data.access_token) {
        throw new Error('Error obteniendo token de PayPal');
    }
    
    return data.access_token;
}

app.post('/api/payments/paypal/create-order', paymentLimiter, async (req, res) => {
    const { checkoutToken, returnUrl = 'https://xn--bon-joa.com/pago-exitoso', cancelUrl = 'https://xn--bon-joa.com/carrito' } = req.body;
    
    if (!checkoutToken) {
        return res.status(400).json({ success: false, error: 'Token requerido' });
    }
    
    try {
        const tokenDoc = await firestore.collection('checkoutTokens').doc(checkoutToken).get();
        if (!tokenDoc.exists || tokenDoc.data().exp < Date.now()) {
            return res.status(400).json({ success: false, error: 'Token inválido o expirado' });
        }
        
        const tokenData = tokenDoc.data();
        const total = tokenData.total;
        const accessToken = await getPayPalAccessToken();
        
        const orderData = {
            intent: 'CAPTURE',
            purchase_units: [{
                reference_id: checkoutToken.substring(0, 64),
                custom_id: checkoutToken.substring(0, 127),
                amount: {
                    currency_code: 'MXN',
                    value: total.toFixed(2)
                },
                items: tokenData.validatedItems.map(item => ({
                    name: item.nombre.substring(0, 127),
                    quantity: String(item.cantidad || 1),
                    unit_amount: { 
                        currency_code: 'MXN', 
                        value: item.precioReal.toFixed(2) 
                    }
                }))
            }],
            application_context: {
                return_url: returnUrl,
                cancel_url: cancelUrl,
                brand_name: 'Bonu Marketplace',
                user_action: 'PAY_NOW',
                shipping_preference: 'NO_SHIPPING'
            }
        };
        
        const response = await fetch(`${PAYPAL_API_URL}/v2/checkout/orders`, {
            method: 'POST',
            headers: { 
                'Authorization': `Bearer ${accessToken}`, 
                'Content-Type': 'application/json' 
            },
            body: JSON.stringify(orderData)
        });
        
        const data = await response.json();
        
        if (data.id) {
            const approveLink = data.links?.find(link => link.rel === 'approve')?.href;
            console.log(`✅ PayPal orden creada: ${data.id} - $${total} MXN`);
            
            res.json({ 
                success: true, 
                orderId: data.id, 
                approveLink 
            });
        } else {
            console.error('❌ Error PayPal:', data);
            res.status(500).json({ 
                success: false, 
                error: data.message || data.details?.[0]?.description || 'Error al crear orden PayPal' 
            });
        }
    } catch (error) {
        console.error('❌ Error PayPal:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/payments/paypal/capture', paymentLimiter, async (req, res) => {
    const { orderID, checkoutToken } = req.body;
    
    if (!orderID || !checkoutToken) {
        return res.status(400).json({ 
            success: false, 
            error: 'orderID y checkoutToken requeridos' 
        });
    }
    
    try {
        const accessToken = await getPayPalAccessToken();
        
        const captureRes = await fetch(`${PAYPAL_API_URL}/v2/checkout/orders/${orderID}/capture`, {
            method: 'POST',
            headers: { 
                'Authorization': `Bearer ${accessToken}`, 
                'Content-Type': 'application/json' 
            }
        });
        
        const captureData = await captureRes.json();
        
        if (captureData.status !== 'COMPLETED') {
            console.warn(`⚠️ PayPal capture no completado: ${orderID} - Status: ${captureData.status}`);
            return res.status(400).json({ 
                success: false, 
                error: `Pago no completado. Status: ${captureData.status}`,
                details: captureData.details
            });
        }
        
        const purchaseUnit = captureData.purchase_units?.[0];
        const tokenFromPayPal = purchaseUnit?.custom_id || purchaseUnit?.reference_id;
        
        if (tokenFromPayPal !== checkoutToken) {
            console.error(`🚫 PayPal token no coincide: ${tokenFromPayPal} vs ${checkoutToken}`);
            return res.status(400).json({ 
                success: false, 
                error: 'Token de checkout no coincide' 
            });
        }
        
        const tokenDoc = await firestore.collection('checkoutTokens').doc(checkoutToken).get();
        if (!tokenDoc.exists) {
            return res.status(400).json({ success: false, error: 'Token no encontrado' });
        }
        
        const tokenData = tokenDoc.data();
        const paypalAmount = parseFloat(purchaseUnit?.payments?.captures?.[0]?.amount?.value || 0);
        
        if (Math.abs(paypalAmount - tokenData.total) > 0.01) {
            console.error(`🚫 PayPal monto no coincide: ${paypalAmount} vs ${tokenData.total}`);
            return res.status(400).json({ success: false, error: 'Monto no coincide' });
        }
        
        const captureId = purchaseUnit?.payments?.captures?.[0]?.id || captureData.id;
        const payerEmail = captureData.payer?.email_address;
        
        const result = await finalizarOrden(checkoutToken, 'PayPal', captureId, payerEmail);
        
        console.log(`✅ Orden creada desde PayPal capture: ${result.orderId}`);
        
        res.json({ 
            success: true, 
            orderId: result.orderId,
            captureId,
            paymentStatus: captureData.status
        });
    } catch (error) {
        console.error('❌ Error capturando PayPal:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

/* ========== CHECKOUT SEGURO ========== */
app.post('/api/checkout', checkoutLimiter, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { 
        cart, 
        cuponCode, 
        cashbackToUse, 
        userId, 
        customerEmail, 
        customerName, 
        shippingAddress,
        shippingDetalles = null,
        rfc = '',
        razonSocial = '',
        regimenFiscal = '',
        usoCFDI = '',
        requireInvoice = false,
        phone = ''
    } = req.body;
    
    if (!cart?.length) {
        return res.status(400).json({ success: false, error: 'Carrito vacío' });
    }
    
    if (!customerName || !customerEmail || !shippingAddress) {
        return res.status(400).json({ 
            success: false, 
            error: 'Nombre, email y dirección son requeridos' 
        });
    }
    
    if (!isValidEmail(customerEmail)) {
        return res.status(400).json({ success: false, error: 'Email inválido' });
    }
    
    const safeCustomerName = sanitize(customerName).substring(0, 200);
    const safeCustomerEmail = customerEmail.toLowerCase().trim().substring(0, 200);
    const safeRfc = sanitize(rfc).substring(0, 20);
    const safeRazonSocial = sanitize(razonSocial).substring(0, 200);
    const safeRegimenFiscal = sanitize(regimenFiscal).substring(0, 100);
    const safeUsoCFDI = sanitize(usoCFDI).substring(0, 50);
    const safePhone = sanitize(phone).substring(0, 20);
    
    let subtotal = 0;
    const validatedItems = [];
    
    for (const item of cart) {
        if (!item.id) {
            return res.status(400).json({ success: false, error: 'Producto sin ID' });
        }
        
        const cantidad = parseInt(item.cantidad) || 1;
        if (cantidad < 1 || cantidad > 99) {
            return res.status(400).json({ 
                success: false, 
                error: `Cantidad inválida para producto ${item.id}` 
            });
        }
        
        const prodRef = firestore.collection('productos').doc(item.id);
        const prodDoc = await prodRef.get();
        
        if (!prodDoc.exists) {
            return res.status(404).json({ 
                success: false, 
                error: `Producto ${item.id} no existe` 
            });
        }
        
        const prod = prodDoc.data();
        /* [FASTSALES v9.9.3 - CANDADO DEL MIÉRCOLES] los productos Fast Sales SOLO se
           pueden comprar el miércoles (hora CDMX). Regla de Alberto: fuera de ese día
           el backend rechaza el pedido aunque alguien tenga el enlace del producto. */
        if (String((prod && prod.tipo) || '') === 'FastSales' && !fastSalesEsMiercoles()) {
            return res.status(403).json({ success: false, error: '⚡ Fast Sales abre SOLO los miércoles. Estos productos solo se pueden comprar ese día.' });
        }
        /* [OCULTAR-PROV 2026-12-10] el costo real del proveedor vive en la colección
           privada (no en el doc público). Para la caja de 4 cuentas se une aquí. */
        const privProd = await leePriv(item.id);
        const costoProveedorReal = parseFloat(privProd.precioProveedor) || parseFloat(prod.precioProveedor) || 0;
        
        if ((prod.stock || 0) < cantidad) {
            return res.status(409).json({ 
                success: false, 
                error: `"${prod.nombre}" sin stock suficiente. Disponible: ${prod.stock || 0}` 
            });
        }
        
        /* [VERSIONES-PRECIO 2026-11-20] precio de la VERSIÓN elegida (ej. 200 leds / 700 leds).
           El precio SIEMPRE sale de Firestore, nunca del cliente (anti-manipulación). */
        const versionPedida = typeof item.version === 'string' ? sanitize(item.version).trim().slice(0, 60) : '';
        let precioReal = parseFloat(prod.precioFinal) || 0;
        let nombreItem = prod.nombre;
        if (versionPedida) {
            const listaVp = Array.isArray(prod.variantesPrecio) ? prod.variantesPrecio : [];
            const vOk = listaVp.find(v => v && typeof v.nombre === 'string' && v.nombre.trim().toLowerCase() === versionPedida.toLowerCase());
            if (!vOk) {
                return res.status(400).json({ success: false, error: `La versión "${versionPedida}" de "${prod.nombre}" ya no existe. Quita el producto del carrito y agrégalo de nuevo.` });
            }
            const precioVersion = parseFloat(vOk.precio) || 0;
            if (precioVersion > 0) precioReal = precioVersion;
            nombreItem = prod.nombre + ' — ' + versionPedida;
        }
        
        if (precioReal <= 0) {
            return res.status(400).json({ 
                success: false, 
                error: `Precio inválido para "${prod.nombre}"` 
            });
        }
        
        if (item.precioFinal !== undefined && Math.abs(precioReal - item.precioFinal) > 0.01) {
            console.warn(`⚠️ Intento de manipulación de precio detectado:`);
            console.warn(`   Producto: ${prod.nombre}`);
            console.warn(`   Precio real: ${precioReal}`);
            console.warn(`   Precio enviado: ${item.precioFinal}`);
            console.warn(`   IP: ${req.ip}`);
        }
        
        validatedItems.push({
            id: item.id,
            nombre: nombreItem,
            version: versionPedida || null,
            cantidad: cantidad,
            precioReal: precioReal,
            costoEnvio: parseFloat(prod.costoEnvio) || 0,
            proveedor: 'Bonü',
            precioProveedor: costoProveedorReal || precioReal,
            /* SAGA 4: cashback promo publicado para este producto (7,8,10,12,15,18,20) si existe */
            cashbackPromo: Math.min(CASHBACK_MAX_PRODUCTO, parseFloat(prod.cashbackPromo) || 0),
            /* [FLASH-MARGEN50 v9.3] los productos Flash NO ganan cashback (decisión del
               dueño): flag sinCashback en su documento o tipo Flash. El carrito de
               Flash paga 0 de cashback, línea por línea, sin importar el nivel. */
            sinCashback: !!(prod.sinCashback) || String(prod.tipo || '') === 'Flash',
            /* [BG-CHECKOUT 2026-11-18] TOPE BONÜGIFT: solo los productos con regalito 🎁 se pueden
               pagar con saldo, y de cada uno solo su % publicado (pctBonuGift, default 20%). */
            regalo: !!(prod.regalo),
            pctBonuGift: Math.min(50, Math.max(5, parseInt(prod.pctBonuGift, 10) || 20))
        });
        
        subtotal += precioReal * cantidad;
    }
    
    let descuento = 0;
    let cuponAplicado = null;
    
    if (cuponCode) {
        const cuponSnap = await firestore.collection('cupones')
            .where('codigo', '==', cuponCode.toUpperCase())
            .where('activo', '==', true)
            .get();
        
        if (!cuponSnap.empty) {
            const cuponDoc = cuponSnap.docs[0];
            const cupon = cuponDoc.data();
            const expira = cupon.expira ? new Date(cupon.expira) : null;
            
            if ((!expira || expira > new Date()) && 
                (!cupon.usosMax || (cupon.usos || 0) < cupon.usosMax) && 
                subtotal >= (cupon.minimoCompra || 0)) {
                
                descuento = subtotal * (cupon.descuento || 0) / 100;
                cuponAplicado = { 
                    id: cuponDoc.id, 
                    codigo: cupon.codigo, 
                    descuento: cupon.descuento 
                };
            }
        }
    }
    
    let cashbackUsar = 0;
    let userCashbackBalance = 0;
    
    /* [BG-CHECKOUT 2026-11-18] AQUÍ SE APLICA EL DESCUENTO DEL BONÜGIFT AL PAGAR:
       el cliente elige cuánto saldo (Free Cash) usar con el slider del checkout y el servidor
       lo valida y lo resta del total antes de cobrar con la pasarela (BonuPay/Stripe/PayPal/MP).
       Tope BonüGift (server-side): solo productos con 🎁, máximo su % publicado por producto. */
    const topeBonuGift = Math.round(validatedItems.reduce(
        (s, i) => s + (i.regalo ? i.precioReal * i.cantidad * (i.pctBonuGift / 100) : 0), 0) * 100) / 100;
    if (userId && cashbackToUse > 0) {
        const userDoc = await firestore.collection('clientes').doc(userId).get();
        if (userDoc.exists) {
            userCashbackBalance = userDoc.data().cashbackBalance || 0;
            const maxPermitido = (subtotal - descuento) * 0.5;
            cashbackUsar = Math.round(Math.min(
                parseFloat(cashbackToUse) || 0,
                userCashbackBalance,
                maxPermitido,
                topeBonuGift
            ) * 100) / 100;
        }
    }
    
    const envio = subtotal >= 999 ? 0 : validatedItems.reduce((s, i) => s + (i.costoEnvio || 0), 0);
    /* [IVA INCLUIDO 2026-11-10] El precio publicado YA trae el IVA 16% dentro.
       Ya NO se suma al total: el cliente paga lo publicado + envío.
       Solo se registra el IVA contenido (16/116) para SAT / Caja BonuPay. */
    const iva = Math.round(((subtotal - descuento) * 16 / 116) * 100) / 100;
    const total = Math.round((subtotal - descuento - cashbackUsar + envio) * 100) / 100;
    
    if (total <= 0) {
        return res.status(400).json({ success: false, error: 'Total inválido' });
    }
    
    const token = crypto.randomBytes(32).toString('hex');
    const payload = {
        token,
        userId: userId || null,
        customerEmail: safeCustomerEmail,
        customerName: safeCustomerName,
        shippingAddress: typeof shippingAddress === 'string' ? { direccion: shippingAddress } : shippingAddress,
        shippingDetalles: (shippingDetalles && typeof shippingDetalles === 'object') ? shippingDetalles : null,
        validatedItems,
        subtotal,
        descuento,
        cuponAplicado,
        cashbackUsar,
        userCashbackBalance,
        topeBonuGift,
        envio,
        iva,
        total,
        rfc: safeRfc,
        razonSocial: safeRazonSocial,
        regimenFiscal: safeRegimenFiscal,
        usoCFDI: safeUsoCFDI,
        requireInvoice: requireInvoice,
        phone: safePhone,
        exp: Date.now() + 10 * 60 * 1000,
        createdAt: new Date().toISOString(),
        ip: req.ip
    };
    
    await firestore.collection('checkoutTokens').doc(token).set(payload);
    
    console.log(`✅ Checkout token creado: ${token.substring(0, 8)}... - Total: $${total} MXN`);
    
    res.json({ 
        success: true, 
        token, 
        total,
        descuentoAplicado: Math.round(descuento * 100) / 100,
        cashbackAplicado: cashbackUsar,
        topeBonuGift: topeBonuGift,
        expiresAt: payload.exp
    });
});

/* ========== FUNCIÓN PARA CREAR ORDEN ========== */
let finalizarOrden = async (checkoutToken, paymentMethod, paymentId, payerEmail = null) => {
    if (!firestore) throw new Error('Firestore no disponible');
    
    const tokenDoc = await firestore.collection('checkoutTokens').doc(checkoutToken).get();
    if (!tokenDoc.exists) throw new Error('Token no encontrado');
    
    const data = tokenDoc.data();
    
    if (data.exp < Date.now()) throw new Error('Token expirado');
    
    const processedRef = firestore.collection('processedPayments').doc(paymentId);
    const processedDoc = await processedRef.get();
    
    if (processedDoc.exists) {
        console.log(`⚠️ Pago ${paymentId} ya procesado. Orden: ${processedDoc.data().orderId}`);
        return { alreadyProcessed: true, orderId: processedDoc.data().orderId };
    }
    
    /* [CJ-AUTO 2026-12-06] Costo proveedor por ítem: SOLO si el producto trae precioProveedor real
       (menor al precio de venta). Sirve para el desglose de ganancia del pedido. */
    const costoProveedores = Math.round((data.validatedItems || []).reduce((s, i) => {
        const pp = parseFloat(i.precioProveedor) || 0;
        return s + ((pp > 0 && pp < (i.precioReal || 0)) ? pp * (i.cantidad || 1) : 0);
    }, 0) * 100) / 100;
    const gananciaEstimada = Math.round(((data.total || 0) - costoProveedores) * 100) / 100;
    
    const orderId = `ORD-${Date.now()}`;
    const orderData = {
        id: orderId,
        usuario: data.customerName || (data.userId ? 'Cliente' : 'Invitado'),
        emailCliente: data.customerEmail || payerEmail,
        items: data.validatedItems.map(i => ({
            id: i.id,
            nombre: i.nombre,
            cantidad: i.cantidad,
            precio: i.precioReal,
            proveedor: i.proveedor,
            costoProveedor: ((parseFloat(i.precioProveedor) || 0) > 0 && (parseFloat(i.precioProveedor) || 0) < (i.precioReal || 0)) ? parseFloat(i.precioProveedor) : null
        })),
        direccion: data.shippingAddress || {},
        direccionDetalles: (shippingDetalles && typeof shippingDetalles === 'object') ? shippingDetalles : null,
        total: data.total,
        costoProveedores,
        gananciaEstimada,
        pasarela: paymentMethod,
        estado: 'pagado',
        fecha: new Date().toISOString(),
        cuponAplicado: data.cuponAplicado?.codigo || null,
        cashbackUsado: data.cashbackUsar || 0,
        paymentId: paymentId,
        rfc: data.rfc || '',
        razonSocial: data.razonSocial || '',
        regimenFiscal: data.regimenFiscal || '',
        usoCFDI: data.usoCFDI || '',
        requireInvoice: data.requireInvoice || false,
        phone: data.phone || '',
        subtotal: data.subtotal || 0,
        envio: data.envio || 0,
        iva: data.iva || 0,
        descuento: data.descuento || 0
    };
    
    await firestore.collection('pedidos').doc(orderId).set(orderData);
    
    const batch = firestore.batch();
    
    for (const item of data.validatedItems) {
        const prodRef = firestore.collection('productos').doc(item.id);
        batch.update(prodRef, { 
            stock: admin.firestore.FieldValue.increment(-item.cantidad) 
        });
    }
    
    if (data.userId) {
        const userRef = firestore.collection('clientes').doc(data.userId);
        /* SAGA 4: cashback por niveles (5% base · 10% >$45,000 con 6 pzas c/u · 15% >$60,000)
           más las promos por producto publicadas (cashbackPromo) cuando son mayores */
        const cashbackOrden = calcularCashbackOrden(data.validatedItems, data.total);
        const cashbackGanado = cashbackOrden.monto;
        console.log(`💰 Cashback nivel ${cashbackOrden.porcentajeNivel}% (${cashbackOrden.nivel}): $${cashbackGanado} de $${data.total}`);
        
        batch.update(userRef, {
            cashbackBalance: admin.firestore.FieldValue.increment(
                -(data.cashbackUsar || 0) + cashbackGanado
            ),
            cashbackHistory: admin.firestore.FieldValue.arrayUnion({
                amount: cashbackGanado,
                porcentaje: cashbackOrden.porcentajeNivel,
                nivel: cashbackOrden.nivel,
                detalle: cashbackOrden.lineas,
                orderId,
                date: new Date().toISOString(),
                type: 'earned'
            })
        });
    }
    
    if (data.cuponAplicado?.id) {
        const cuponRef = firestore.collection('cupones').doc(data.cuponAplicado.id);
        batch.update(cuponRef, { 
            usos: admin.firestore.FieldValue.increment(1) 
        });
    }
    
    const txRef = firestore.collection('transacciones').doc();
    batch.set(txRef, {
        ordenId: orderId,
        monto: data.total,
        pasarela: paymentMethod,
        estado: 'completada',
        paymentId: paymentId,
        fecha: new Date().toISOString()
    });
    
    await batch.commit();
    invalidarCacheProductos();
    
    await processedRef.set({ 
        orderId, 
        paymentId, 
        processedAt: new Date().toISOString() 
    });
    
    await tokenDoc.ref.delete();
    
    if (data.customerEmail) {
        sendConfirmationEmail({
            orderId,
            customerEmail: data.customerEmail,
            customerName: data.customerName || 'Cliente',
            total: data.total,
            items: data.validatedItems,
            shippingAddress: data.shippingAddress,
            paymentMethod,
            date: orderData.fecha,
            subtotal: data.subtotal || 0,
            envio: data.envio || 0,
            iva: data.iva || 0,
            descuento: data.descuento || 0,
            cashbackUsado: data.cashbackUsar || 0,
            rfc: data.rfc || '',
            razonSocial: data.razonSocial || '',
            regimenFiscal: data.regimenFiscal || '',
            usoCFDI: data.usoCFDI || '',
            requireInvoice: data.requireInvoice || false,
            phone: data.phone || '',
            estado: 'pagado',
            cuponAplicado: data.cuponAplicado?.codigo || ''
        }).catch(err => console.error('Error email:', err.message));
    }
    
        try {
        emitNewOrder({ id: orderId, usuario: data.customerName || 'Cliente', total: data.total });
    } catch (err) {
        console.error('emitNewOrder fallo:', err.message);
    }
    
    /* 📲 Aviso WhatsApp: nueva venta (con entrega estimada) */
    try {
        const fVMin = fechaEntregaTxt(sumarDiasHabiles(ENTREGA_MIN_HABILES));
        const fVMax = fechaEntregaTxt(sumarDiasHabiles(ENTREGA_MAX_HABILES));
        const itemsVenta = data.validatedItems || [];
        const nPiezas = itemsVenta.reduce((a, it) => a + (Number(it.cantidad) || 1), 0);
        const listaArt = itemsVenta.slice(0, 5).map(it => '• ' + waSanitizar(it.nombre || it.id, 42) + (Number(it.cantidad) > 1 ? ' x' + it.cantidad : '')).join('\n');
        waEnviarCallMeBot('💰 ¡VENTA EN BONÜ.COM! 🎉\n\n🧾 Orden: ' + orderId + '\n💳 Pago: ' + paymentMethod + '\n📦 ' + nPiezas + ' pza(s):\n' + listaArt + (itemsVenta.length > 5 ? '\n• +' + (itemsVenta.length - 5) + ' más' : '') + '\n💵 Total: $' + Number(data.total).toFixed(2) + ' MXN\n👤 ' + waSanitizar(data.customerName || 'Cliente', 60) + '\n🚚 Entrega estimada: ' + fVMin + ' — ' + fVMax + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })).catch(() => {});
    } catch (errW) { console.warn('Aviso WhatsApp venta fallo:', errW.message); }

    /* [CJ-AUTO 2026-12-06] Pedido automático a CJ Dropshipping (fondo, no bloquea la venta) */
    try {
        cjAutoPedido(orderId).catch(e => console.warn('CJ-AUTO fallo:', e.message));
    } catch (eCJ) { console.warn('CJ-AUTO lanzamiento fallo:', eCJ.message); }

    console.log(`✅ Orden creada: ${orderId} - ${paymentMethod} - $${data.total} MXN`);
    
    return { orderId };
};
/* ========== WEBHOOKS ========== */
app.post('/api/webhook/stripe', async (req, res) => {
    if (!stripe || !STRIPE_WEBHOOK_SECRET) return res.sendStatus(200);
    
    const sig = req.headers['stripe-signature'];
    let event;
    
    try {
        event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
    } catch (err) {
        console.error('❌ Firma Stripe inválida:', err.message);
        return res.status(400).send();
    }
    
    if (event.type === 'payment_intent.succeeded') {
        const intent = event.data.object;
        const checkoutToken = intent.metadata?.checkoutToken;
        
        if (!checkoutToken) {
            console.warn('⚠️ Stripe webhook sin checkoutToken');
            return res.sendStatus(200);
        }
        
        try {
            await finalizarOrden(checkoutToken, 'Stripe', intent.id, intent.receipt_email);
            console.log(`✅ Orden creada desde Stripe webhook: ${checkoutToken}`);
        } catch (error) {
    console.error('❌ Error procesando webhook Stripe:', error.message);
    return res.status(500).send();
}
    } else if (event.type === 'payment_intent.payment_failed') {
        const intent = event.data.object;
        console.warn(`⚠️ Stripe payment failed: ${intent.id}`);
    }
    
    res.sendStatus(200);
});

app.post('/api/webhook/mercadopago', async (req, res) => {
    res.sendStatus(200);
    
    try {
        const body = JSON.parse(req.body.toString());
        const { type, data } = body;
        
        if (type === 'payment' && data?.id) {
            const paymentResponse = await fetch(`${MERCADO_PAGO_API_URL}/payments/${data.id}`, {
                headers: { 'Authorization': `Bearer ${MERCADO_PAGO_ACCESS_TOKEN}` }
            });
            
            const payment = await paymentResponse.json();
            
            if (payment.status === 'approved') {
                const checkoutToken = payment.external_reference;
                
                if (checkoutToken) {
                    await finalizarOrden(checkoutToken, 'MercadoPago', payment.id, payment.payer?.email);
                    console.log(`✅ Orden creada desde MP webhook: ${checkoutToken}`);
                }
            } else {
                console.log(`ℹ️ MP payment ${data.id} status: ${payment.status}`);
            }
        }
    } catch (error) { 
        console.error('❌ Error webhook MP:', error.message); 
    }
});

app.post('/api/webhook/bonupay', async (req, res) => {
    res.sendStatus(200);
    
    try {
        const body = JSON.parse(req.body.toString());
        const { type, data } = body;
        
        if (type === 'payment' && data?.id) {
            const accessToken = BONUPAY_ACCESS_TOKEN || MERCADO_PAGO_ACCESS_TOKEN;
            
            const paymentResponse = await fetch(`${MERCADO_PAGO_API_URL}/payments/${data.id}`, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            
            const payment = await paymentResponse.json();
            
            if (payment.status === 'approved') {
                const checkoutToken = payment.external_reference;
                if (checkoutToken) {
                    await finalizarOrden(checkoutToken, 'BonuPay', payment.id, payment.payer?.email);
                }
            }
        }
    } catch (error) { 
        console.error('❌ Error webhook BonuPay:', error.message); 
    }
});

app.post('/api/webhook/paypal', async (req, res) => {
    res.sendStatus(200);
    
    try {
        const event = JSON.parse(req.body.toString());
        
        if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
            const capture = event.resource;
            const checkoutToken = capture.custom_id;
            
            if (checkoutToken) {
                const accessToken = await getPayPalAccessToken();
                const orderRes = await fetch(`${PAYPAL_API_URL}/v2/checkout/orders/${capture.supplementary_data?.related_ids?.order_id || capture.id}`, {
                    headers: { 'Authorization': `Bearer ${accessToken}` }
                });
                
                const orderData = await orderRes.json();
                
                if (orderData.status === 'COMPLETED') {
                    await finalizarOrden(checkoutToken, 'PayPal', capture.id);
                    console.log(`✅ Orden creada desde PayPal webhook: ${checkoutToken}`);
                }
            }
        }
    } catch (error) { 
        console.error('❌ Error webhook PayPal:', error.message); 
    }
});

/* ========== RUTAS PÚBLICAS ========== */
/* ========== [CJ-AUTO 2026-12-06] AGENTE CJ — CONEXIÓN, MAPEO Y ESTADO (clave o admin) ========== */
const _cjMapeoEnCurso = { activo: false };

async function cjMapearTodoFondo() {
    if (_cjMapeoEnCurso.activo) return;
    _cjMapeoEnCurso.activo = true;
    const estadoRef = firestore.collection('config').doc('cj_mapeo_estado');
    try {
        /* [OCULTAR-PROV 2026-12-10] el mapeo trabaja con la colección PRIVADA:
           solo los productos del catálogo internacional tienen documento privado */
        const snap = await firestore.collection('productos_priv').get();
        const prods = [];
        snap.forEach(d => {
            const v = d.data() || {};
            if (String(v.cjPid || '').indexOf('AE') === 0) return; /* los del catálogo internacional B no se mapean aquí */
            if (!v.cjVidDefault && v.cjMapeo !== 'sin-sku') prods.push({ id: d.id, sku: String(v.cjSku || v.skuPub || '').trim() });
        });
        await estadoRef.set({ enCurso: true, total: prods.length, ok: 0, fallo: 0, actualizado: new Date().toISOString() }, { merge: true });
        let ok = 0, fallo = 0;
        for (const p of prods) {
            if (!p.sku) {
                await firestore.collection('productos_priv').doc(p.id).set({ cjMapeo: 'sin-sku' }, { merge: true });
                continue;
            }
            try {
                const token = await getCJToken();
                const r1 = await fetch(`${CJ_API_URL}/product/list?productSku=${encodeURIComponent(p.sku)}&pageNum=1&pageSize=1`, { headers: { 'CJ-Access-Token': token } });
                const d1 = await r1.json();
                const item = ((d1.data || {}).list || [])[0];
                if (d1.code !== 200 || !item || !String(p.sku).startsWith(String(item.productSku || ''))) {
                    fallo++;
                    await firestore.collection('productos_priv').doc(p.id).set({ cjMapeo: 'revisar', cjError: 'SKU no hallado en el catálogo' }, { merge: true });
                    await estadoRef.set({ fallo, actualizado: new Date().toISOString() }, { merge: true });
                    await new Promise(r => setTimeout(r, 900));
                    continue;
                }
                const r2 = await fetch(`${CJ_API_URL}/product/query?pid=${encodeURIComponent(item.pid)}`, { headers: { 'CJ-Access-Token': token } });
                const d2 = await r2.json();
                const variantes = ((d2.data || {}).variants || []);
                if (d2.code !== 200 || !variantes.length) {
                    fallo++;
                    await estadoRef.set({ fallo, actualizado: new Date().toISOString() }, { merge: true });
                    await new Promise(r => setTimeout(r, 900));
                    continue;
                }
                const compactas = variantes.slice(0, 40).filter(v => v.vid).map(v => ({ vid: v.vid, sku: v.variantSku || '', key: v.variantKey || '', precio: parseFloat(v.variantSellPrice) || 0 }));
                const elegida = compactas.find(c => c.sku === p.sku) || compactas[0];
                await firestore.collection('productos_priv').doc(p.id).set({
                    cjPid: item.pid,
                    cjVidDefault: elegida.vid,
                    cjSkuDefault: elegida.sku,
                    cjVariantes: compactas,
                    cjMapeo: 'auto',
                    cjMapeoFecha: new Date().toISOString()
                }, { merge: true });
                ok++;
                await estadoRef.set({ ok, fallo, actualizado: new Date().toISOString() }, { merge: true });
            } catch (e) { fallo++; }
            await new Promise(r => setTimeout(r, 900));
        }
        await estadoRef.set({ enCurso: false, ok, fallo, terminado: new Date().toISOString() }, { merge: true });
        console.log(`🤖 Mapeo terminado: ${ok} OK, ${fallo} fallo`);
    } catch (e) {
        await estadoRef.set({ enCurso: false, error: e.message, terminado: new Date().toISOString() }, { merge: true });
    } finally { _cjMapeoEnCurso.activo = false; }
}

app.post('/admin-cj-config', verificarAdminOClave, async (req, res) => {
    const apiKey = String((req.body || {}).apiKey || '').trim();
    if (!apiKey || apiKey.length < 10) return res.status(400).json({ success: false, error: 'apiKey requerida' });
    if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    const tasaIn = parseFloat((req.body || {}).tasaUsdMxn); /* [CJ-TASA 2026-12-06] tipo de cambio USD→MXN ajustable */
    const tasaAutoIn = (req.body || {}).tasaAuto; /* [DOLAR-MIN20 2026-12-06] true = usar dólar real de internet con la regla mínimo-$20/cierre-arriba; false = volver al modo manual */
    await firestore.collection('config').doc('cj_config').set({
        apiKey,
        ...(isFinite(tasaIn) && tasaIn > 1 && tasaIn < 100 ? { tasaUsdMxn: tasaIn } : {}),
        ...(tasaAutoIn === true ? { tasaAuto: true } : (tasaAutoIn === false ? { tasaAuto: admin.firestore.FieldValue.delete() } : {})),
        actualizado: new Date().toISOString()
    }, { merge: true });
    cjAccessToken = null;
    cjApiKeyCache = '';
    cjApiKeyCacheExpira = 0;
    cjTasaCache = { valor: 0, expira: 0 };
    let tokenOk = false;
    try { tokenOk = !!(await getCJToken()); } catch (e) { tokenOk = false; }
    res.json({ success: true, tokenOk });
});

app.get('/admin-cj-estado', verificarAdminOClave, async (req, res) => {
    if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    const cx = await cjEstadoConexion();
    let mapeados = 0, sinSku = 0, pendientes = 0, total = 0;
    try {
        /* [OCULTAR-PROV 2026-12-10] el estado se cuenta con la colección privada */
        const snap = await firestore.collection('productos_priv').get();
        snap.forEach(d => {
            const v = d.data() || {};
            if (String(v.cjPid || '').indexOf('AE') === 0) return; /* catálogo internacional B: aparte */
            total++;
            if (v.cjVidDefault) mapeados++;
            else if (v.cjMapeo === 'sin-sku') sinSku++;
            else pendientes++;
        });
    } catch (e) {}
    let mapeo = {};
    try { const md = await firestore.collection('config').doc('cj_mapeo_estado').get(); mapeo = md.data() || {}; } catch (e) {}
    const tasaAplicada = await cjTasaUsdMxn().catch(() => 20);
    res.json({ success: true, ...cx, total, mapeados, sinSku, pendientes, mapeo, autoActivo: true, tasaUsdMxn: tasaAplicada, tasaFuente: cjTasaCache.fuente || '' });
});

app.post('/admin-cj-mapear', verificarAdminOClave, async (req, res) => {
    if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    if (_cjMapeoEnCurso.activo) return res.json({ success: true, mensaje: 'Mapeo ya en curso' });
    cjMapearTodoFondo().catch(e => console.warn('cjMapearTodoFondo:', e.message));
    res.json({ success: true, mensaje: 'Mapeo iniciado en segundo plano' });
});

app.post('/admin-cj-mapear-sku', verificarAdminOClave, async (req, res) => {
    const { productoId, sku } = req.body || {};
    const skuLimpio = String(sku || '').trim();
    if (!productoId || !skuLimpio) return res.status(400).json({ success: false, error: 'productoId y sku requeridos' });
    if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    try {
        const token = await getCJToken();
        const r1 = await fetch(`${CJ_API_URL}/product/list?productSku=${encodeURIComponent(skuLimpio)}&pageNum=1&pageSize=1`, { headers: { 'CJ-Access-Token': token } });
        const d1 = await r1.json();
        const item = ((d1.data || {}).list || [])[0];
        if (d1.code !== 200 || !item) return res.status(404).json({ success: false, error: 'SKU no hallado en CJ' });
        const r2 = await fetch(`${CJ_API_URL}/product/query?pid=${encodeURIComponent(item.pid)}`, { headers: { 'CJ-Access-Token': token } });
        const d2 = await r2.json();
        const variantes = ((d2.data || {}).variants || []);
        if (!variantes.length) return res.status(404).json({ success: false, error: 'Producto CJ sin variantes' });
        const compactas = variantes.slice(0, 40).filter(v => v.vid).map(v => ({ vid: v.vid, sku: v.variantSku || '', key: v.variantKey || '', precio: parseFloat(v.variantSellPrice) || 0 }));
        const elegida = compactas.find(c => c.sku === skuLimpio) || compactas[0];
        /* [OCULTAR-PROV 2026-12-10] el mapeo se guarda en la colección PRIVADA, no en el doc público */
        await firestore.collection('productos_priv').doc(String(productoId).slice(0, 60)).set({
            cjPid: item.pid,
            cjVidDefault: elegida.vid,
            cjSkuDefault: elegida.sku,
            cjVariantes: compactas,
            cjMapeo: 'auto',
            cjMapeoFecha: new Date().toISOString()
        }, { merge: true });
        res.json({ success: true, skuRef: elegida.sku, variantes: compactas.length });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/admin-cj-pendientes', verificarAdminOClave, async (req, res) => {
    if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    const out = [];
    try {
        /* [OCULTAR-PROV 2026-12-10] pendientes desde la colección privada (el nombre
           viaja dentro del doc privado para no leer doc por doc) */
        const snap = await firestore.collection('productos_priv').get();
        snap.forEach(d => {
            const v = d.data() || {};
            if (String(v.cjPid || '').indexOf('AE') === 0) return;
            if (!v.cjVidDefault) {
                out.push({ id: d.id, nombre: String(v.nombre || v.nombrePriv || '').slice(0, 90), sku: String(v.cjSku || v.skuPub || ''), mapeo: v.cjMapeo || 'pendiente' });
            }
        });
    } catch (e) {}
    res.json({ success: true, pendientes: out.slice(0, 100), total: out.length });
});

app.get('/', (req, res) => res.json({ 
    success: true, 
    message: 'Bonü Backend v9.9.5 - Producción Completa (guardián de categorías 3EN1 + reportes al WhatsApp del dueño + Fast Sales + llenador de categorías)', 
    env: NODE_ENV,
    timestamp: new Date().toISOString()
}));

app.get('/health', (req, res) => {
    try { flashAutoPing(); } catch (eF) { /* el llenado Flash no tumba el ping */ }
    try { flAutoPing(); } catch (eFL) { /* el llenado ForeverLand tampoco */ }
    res.json({ 
        status: 'healthy', 
        firestore: !!firestore, 
        timestamp: Date.now() 
    });
});

/* ========== [CORREO BONUGIFT 2026-11-09] Envío del correo del código ========== */
const BONUGIFT_IMG_CORREO = 'https://i.ibb.co/wZXNvvXy/bonugift-1000-correo.jpg';
const BONUGIFT_SITIO = 'https://xn--bon-joa.com';
const BONUGIFT_PROMO_FIN = '15 de febrero de 2027';

function correoBonuGiftHTMLServer(email, codigo, montoTxt, nombre) {
    const saludo = nombre ? 'Hola ' + sanitize(nombre) + ' \uD83D\uDC4B' : '\u00A1Hola! \uD83D\uDC4B';
    return `<div style="margin:0;padding:24px 8px;background:#f5f5f4;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;border:2px solid #facc15;">
    <tr><td style="background:#0a0a0a;padding:18px 24px;text-align:center;"><span style="color:#facc15;font-size:30px;font-weight:800;letter-spacing:1px;">bon&uuml;</span><span style="color:#ffffff;font-size:13px;">&nbsp;&nbsp;|&nbsp;&nbsp;bon&uuml;.com — el mercado que te paga</span></td></tr>
    <tr><td style="padding:24px 24px 6px 24px;text-align:center;"><p style="margin:0;color:#111827;font-size:16px;">${saludo}</p><p style="margin:8px 0 0 0;color:#111827;font-size:17px;font-weight:800;line-height:1.5;">&#127881; FELICIDADES, CUMPLISTE NUESTRA DIN&Aacute;MICA<br>Y ESO TE HACE GANADOR DE:</p></td></tr>
    <tr><td style="padding:16px 24px 4px 24px;text-align:center;"><img src="${BONUGIFT_IMG_CORREO}" alt="Bon&uuml;Gift ${montoTxt}" width="560" style="width:100%;max-width:560px;height:auto;border-radius:14px;border:2px solid #facc15;display:block;"></td></tr>
    <tr><td style="padding:14px 24px 4px 24px;text-align:center;"><p style="margin:0;color:#374151;font-size:14px;font-weight:700;">TU C&Oacute;DIGO DE ACTIVACI&Oacute;N — FREE CASH ${montoTxt}</p>
      <div style="margin:10px auto 0 auto;border:3px dashed #facc15;background:#fefce8;border-radius:14px;padding:12px 26px;display:inline-block;"><span style="color:#111827;font-size:26px;font-weight:800;letter-spacing:3px;">${sanitize(codigo)}</span></div>
      <p style="margin:10px 0 0 0;color:#6b7280;font-size:12px;">Tu Bon&uuml;Gift ya llega <b>activada</b>: tu saldo se ve al iniciar sesi&oacute;n. Si no aparece, escr&iacute;belo tal cual en bon&uuml;.com (caja dorada debajo del buscador)</p></td></tr>
    <tr><td style="padding:14px 28px;"><p style="margin:0;color:#111827;font-size:14px;font-weight:700;text-align:center;line-height:1.6;">BON&Uuml; TE ADELANTA TU AGUINALDO PARA QUE PAGUES PARTE DE TUS REGALOS NAVIDE&Ntilde;OS PARA TU FAMILIA, AMIGOS O CONOCIDOS.</p>
      <p style="margin:8px 0 0 0;color:#a16207;font-size:15px;font-weight:800;text-align:center;">&iexcl;DISFRUTA TU BON&Uuml;GIFT Y TU FREE CASH EN BON&Uuml;.COM!</p></td></tr>
    <tr><td style="padding:6px 24px 16px 24px;text-align:center;"><a href="${BONUGIFT_SITIO}" style="display:inline-block;background:#facc15;color:#111827;font-size:15px;font-weight:800;padding:13px 30px;border-radius:999px;text-decoration:none;">&#128722; ACTIVAR Y COMPRAR EN BON&Uuml;.COM</a></td></tr>
    <tr><td style="padding:0 28px 18px 28px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;border-radius:12px;"><tr><td style="padding:14px 16px;">
      <p style="margin:0 0 6px 0;color:#111827;font-size:13px;font-weight:800;">&iquest;C&oacute;mo uso mi Bon&uuml;Gift? (3 pasos)</p>
      <p style="margin:0;color:#4b5563;font-size:12.5px;line-height:1.7;">1&#65039;&#8419; Entra a bon&uuml;.com con tu correo (inicia sesi&oacute;n o reg&iacute;strate): tu Bon&uuml;Gift ya viene <b>activada</b> y tu Free Cash ya est&aacute; en tu saldo. Si no lo ves, pega tu c&oacute;digo en la <b>caja dorada</b> debajo del buscador.<br>2&#65039;&#8419; Elige productos con el <b>&iacute;cono del regalo dorado &#127873;</b> y agr&eacute;alos a tu carrito.<br>3&#65039;&#8419; En el checkout paga <b>10/15/20/25%</b> con tu saldo Bon&uuml;Gift y el resto con tu tarjeta. &iexcl;Y ganas 5% de cashback en tu compra!</p>
    </td></tr></table></td></tr>
    <tr><td style="padding:0 28px 22px 28px;"><p style="margin:0;color:#6b7280;font-size:11px;line-height:1.7;text-align:center;background:#f3f4f6;border-radius:10px;padding:10px 12px;">T&eacute;rminos: tu c&oacute;digo es <b>v&aacute;lido solo 1 vez</b>, <b>no es transferible</b> ni acumulable con otras promociones u ofertas. Aplica &uacute;nicamente en productos marcados con el <b>&iacute;cono del regalo dorado &#127873;</b>. Vigencia: <b>15 d&iacute;as naturales a partir de la activaci&oacute;n</b> de tu c&oacute;digo. Promoci&oacute;n vigente hasta el <b>${BONUGIFT_PROMO_FIN}</b>. Cashback y saldo Bon&uuml;Gift aplican seg&uacute;n la pol&iacute;tica de bon&uuml;.com.</p></td></tr>
    <tr><td style="background:#0a0a0a;padding:14px 24px;text-align:center;"><p style="margin:0;color:#facc15;font-size:12px;font-weight:700;">bon&uuml; te adelanta tu aguinaldo &#127876;</p><p style="margin:4px 0 0 0;color:#9ca3af;font-size:11px;">bon&uuml;.com · Puerto Vallarta, Jal. · Env&iacute;os a todo M&eacute;xico</p></td></tr>
  </table>
</div>`;
}

const giftEmailLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
    message: { success: false, error: 'Demasiados correos. Intenta más tarde.' } });

/* ========== 📲 WHATSAPP (CallMeBot) [v4] — avisos a Alberto (2 números) ========== */
/* CallMeBot México: el número activado va con prefijo 521 (ej. 5216444374228 = +52 1 644 437 4228).
   Opcional en Render → Variables de entorno:
     WHATSAPP_TARGETS  = 5216444374228:apikey1,5213222700732:apikey2   (sobrescribe todo)
     WHATSAPP_APIKEY   = apikey del 644   ·   WHATSAPP_APIKEY2 = apikey del 322
   Sin variables: usa el default de abajo (el 644 ya quedó activado con su apikey).
   Para el 322 270 0732: envía "I allow callmebot to send me messages" al +34 644 51 95 23
   desde ese WhatsApp, copia la apikey que te llegue y ponla en WHATSAPP_APIKEY2. */
function waParseTargets(){
    const raw = (process.env.WHATSAPP_TARGETS || '').trim();
    if(raw){
        return raw.split(',').map(p => { const [tel, key] = p.trim().split(':');
            return { phone: (tel || '').replace(/\D/g, ''), apikey: (key || '').trim() }; })
            .filter(t => t.phone && t.apikey);
    }
    const t1 = { phone: '5216444374228', apikey: (process.env.WHATSAPP_APIKEY || '4905091').trim() };
    const t2 = { phone: '5213222700732', apikey: (process.env.WHATSAPP_APIKEY2 || '').trim() };
    return [t1, t2].filter(t => t.phone && t.apikey);
}
const WA_TARGETS = waParseTargets();
const waConfigurado = WA_TARGETS.length > 0;
const waLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
    message: { success: false, error: 'Demasiados avisos. Intenta más tarde.' } });
function waSanitizar(s, n){ return String(s || '').replace(/[\r\n]+/g, ' ').replace(/[*_~`]/g, '').trim().substring(0, n || 80); }
function waEnviarUno(phone, apikey, msg){
    return new Promise((resolve) => {
        const url = 'https://api.callmebot.com/whatsapp.php?phone=' + encodeURIComponent('+' + phone) + '&text=' + encodeURIComponent(String(msg).substring(0, 1400)) + '&apikey=' + encodeURIComponent(apikey);
        const req = https.get(url, (r) => { r.resume(); resolve({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode }); });
        req.on('error', (e) => resolve({ ok: false, error: e.message }));
        req.setTimeout(12000, () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    });
}
/* Envía el aviso a TODOS los WhatsApp configurados (fan-out) */
async function waEnviarCallMeBot(msg){
    if(!waConfigurado) return { ok: false, enviados: 0, total: 0, error: 'WhatsApp sin apikey CallMeBot activa' };
    const rs = await Promise.all(WA_TARGETS.map(t => waEnviarUno(t.phone, t.apikey, msg)));
    const enviados = rs.filter(r => r.ok).length;
    rs.forEach((r, i) => { if(!r.ok) console.warn('📲 WhatsApp falló a +' + WA_TARGETS[i].phone + ':', r.error || ('HTTP ' + r.status)); });
    return { ok: enviados > 0, enviados, total: WA_TARGETS.length, detalles: rs };
}

/* ========== 🤖 REPORTES DEL AGENTE AL WHATSAPP DE ALBERTO [v9.9.4] ========== */
/* Alberto (2026-12-15): "necesito que el agente me esté reportando todo esto a
   mi whatsapp 6444374228". Los avisos de VENTAS ya llegan por CallMeBot; ahora
   los llenadores (categorías y Fast Sales) también reportan: cada tanda, las
   pausas (cuota de Firebase / CJ), los hitos y un resumen diario ~9:07 am hora
   CDMX. ANTI-SPAM: mínimo 90 segundos entre envíos (cola que junta varios), una
   misma pausa se avisa 1 vez cada 3 horas, tope de 60 reportes rutinarios al
   día (ventas e hitos importantes NO tienen tope). */
const WA_DUENO = '5216444374228';
const REP_COLA = [];
const REP_ESTADO = { enviadosHoy: 0, dia: '', ultimoTs: 0, ultimosClave: {}, gapMs: 90000, resumenDia: '', resumenTimer: false };
function repDiaCDMX(){ const c = new Date(Date.now() - 6*3600*1000); return c.getUTCFullYear() + '-' + (c.getUTCMonth()+1) + '-' + c.getUTCDate(); }
function repClaveDueno(){
    const t = WA_TARGETS.find(x => x.phone === WA_DUENO) || (WA_TARGETS[0] && WA_TARGETS[0].apikey ? WA_TARGETS[0] : null);
    return t && t.apikey ? { phone: t.phone, apikey: t.apikey } : null;
}
async function repEnviarYa(msg){
    const t = repClaveDueno();
    if (!t) return { ok: false, error: 'sin CallMeBot activo' };
    const r = await waEnviarUno(t.phone, t.apikey, msg);
    if (r.ok) REP_ESTADO.enviadosHoy++;
    return r;
}
/* PUSH a la cola: jamás bloquea ni lanza errores. Los reportes de la MISMA
   clave (ej. tandas seguidas del llenador) se JUNTAN en un solo mensaje. */
function reportarDueno(clave, texto, opts){
    try{
        opts = opts || {};
        if (repDiaCDMX() !== REP_ESTADO.dia){ REP_ESTADO.dia = repDiaCDMX(); REP_ESTADO.enviadosHoy = 0; }
        const importante = opts.importante === true;
        if (!importante && REP_ESTADO.enviadosHoy >= 60) return;
        const ahora = Date.now();
        const textoLimpio = String(texto);
        /* DEDUPE inteligente:
           · Claves PAUSA* (cuota, CJ, error): se avisan 1 vez cada 3 h aunque
             el texto traiga fecha distinta (son las que se repiten en cada vuelta).
           · Las demás (tandas, hitos): solo se descartan si el texto es
             EXACTAMENTE igual — las tandas cambian (+N distinto) y jamás se pierde un avance. */
        const previa = REP_ESTADO.ultimosClave[clave];
        const esPausa = clave.indexOf('PAUSA') === 0;
        const repetida = esPausa
            ? (previa && (ahora - previa.ts) < 3*3600*1000)
            : (previa && previa.texto === textoLimpio && (ahora - previa.ts) < 3*3600*1000);
        if (!importante && repetida) return;
        REP_ESTADO.ultimosClave[clave] = { ts: ahora, texto: textoLimpio };
        const previo = (!importante) ? REP_COLA.find(x => x.clave === clave && !x.importante) : null;
        if (previo){ previo.texto = (previo.texto + '\n' + texto).substring(0, 1300); }
        else REP_COLA.push({ clave: clave, texto: String(texto).substring(0, 1300), importante: importante });
    } catch (eRD){ /* los reportes jamás rompen el llenador */ }
}
/* BOMBA de envío: cada 10 segundos revisa la cola y manda TODO junto,
   respetando mínimo 90 s entre mensajes (CallMeBot es estricto con el ritmo). */
setInterval(() => {
    try{
        if (!REP_COLA.length) return;
        if (Date.now() - REP_ESTADO.ultimoTs < REP_ESTADO.gapMs) return;
        const lote = REP_COLA.splice(0, REP_COLA.length);
        if (!lote.length) return;
        const msg = lote.map(x => x.texto).join('\n').substring(0, 1400);
        REP_ESTADO.ultimoTs = Date.now();
        repEnviarYa(msg).then((r) => { if (!r.ok) console.warn('[REPORTES-DUENO] envio falló:', r.error || r.status); }).catch(() => {});
    } catch (eRP){ /* silencioso */ }
}, 10000);
function repResumenDiario(){
    if (REP_ESTADO.resumenTimer) return;
    REP_ESTADO.resumenTimer = true;
    setInterval(async () => {
        try{
            const cdmx = new Date(Date.now() - 6*3600*1000);
            const mmDia = cdmx.getUTCHours()*60 + cdmx.getUTCMinutes();
            if (mmDia < (9*60+7) || mmDia > (9*60+25)) return;
            const hoy = repDiaCDMX();
            if (REP_ESTADO.resumenDia === hoy) return;
            REP_ESTADO.resumenDia = hoy;
            if (!firestore) return;
            const conteos = await catConteoReal();
            const nCat = Object.keys(CAT_KW).length;
            const completas = Object.keys(CAT_KW).filter(c => (conteos[c]||0) >= CAT_META).length;
            const enMarcha = Object.keys(CAT_KW).filter(c => (conteos[c]||0) < CAT_META && (conteos[c]||0) < 100).length;
            const totalProd = Object.values(conteos).reduce((a,b)=>a+b, 0);
            reportarDueno('RESUMEN-DIA', '🌅 BUENOS DÍAS ALBERTO — reporte diario de Bonü\n🤖 Categorías: ' + completas + '/' + nCat + ' completas (meta 300) · ' + enMarcha + ' siguen llenándose\n📦 Productos en la tienda: ~' + totalProd + '\n⚡ Fast Sales: ' + (typeof fsEstado !== 'undefined' && fsEstado.total || 0) + '/' + FS_META + ' (abre SOLO los miércoles)\n💵 Ventas, BonüGift y avisos de pedidos: siguen llegando a este número\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }), { importante: true });
        } catch (eRD2){ /* silencioso */ }
    }, 5 * 60 * 1000);
}
/* Prueba de Alberto: GET /admin-wa-test?clave=AGB-74K2-9013 → llega un mensaje
   de prueba a su WhatsApp 644 para confirmar la conexión de reportes */
app.get('/admin-wa-test', async (req, res) => {
    const clave = String(req.query.clave || req.get('x-clave') || '');
    if (clave !== 'AGB-74K2-9013') return res.status(403).json({ success: false, error: 'No autorizado' });
    const r = await repEnviarYa('🧪 PRUEBA DE REPORTES — Agente Bonü\n✅ Si lees este mensaje, TODO te llegará a este WhatsApp: llenador de categorías, Fast Sales (miércoles amarillos), pausas, hitos, ventas y resumen diario a las 9:07 am.\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
    res.json({ success: r.ok, detalle: r });
});
/* ========== 🤖 REPORTES DEL AGENTE [v9.9.4] fin ========== */

app.post('/api/send-gift-email', giftEmailLimiter, verificarAdmin, async (req, res) => {
    try {
        if (!emailConfigurado || !emailTransporter) {
            return res.status(500).json({ success: false, error: 'Email no configurado en el servidor (EMAIL_USER/EMAIL_PASS)' });
        }
        const to = String(req.body.to || '').trim().toLowerCase();
        const codigo = String(req.body.codigo || '').trim().toUpperCase();
        const monto = Number(req.body.monto) || 1000;
        const nombre = String(req.body.nombre || '').trim().substring(0, 60);
        if (!isValidEmail(to)) return res.status(400).json({ success: false, error: 'Correo del cliente inválido' });
        if (!codigo || codigo.length < 4 || codigo.length > 24) return res.status(400).json({ success: false, error: 'Código inválido' });
        if (!(monto > 0) || monto > 100000) return res.status(400).json({ success: false, error: 'Monto inválido' });
        const montoTxt = formatCurrency(monto);
        const html = correoBonuGiftHTMLServer(to, codigo, montoTxt, nombre);
        await Promise.race([
            emailTransporter.sendMail({
                from: `"Bonü Marketplace" <${process.env.EMAIL_USER}>`,
                to: to,
                subject: `🎁 Tu BonüGift de ${montoTxt} — ¡Felicidades, ganaste tu Free Cash!`,
                html: html
            }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Email timeout')), 15000))
        ]);
        console.log(`📧 BonüGift ${codigo} enviada a ${to} (${montoTxt})`);
        /* 📲 Aviso WhatsApp: entrega de tarjeta BonüGift */
        waEnviarCallMeBot('🎁 BONÜGIFT ENTREGADA\n\n👤 ' + waSanitizar(nombre || 'Cliente', 60) + '\n📧 ' + waSanitizar(to, 60) + '\n💳 Código: ' + codigo + '\n💵 Monto: ' + montoTxt + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })).catch(() => {});
        try {
            if (firestore) {
                await firestore.collection('auditoria').add({
                    fecha: new Date().toISOString(), admin: (req.user && req.user.email) || 'Backend',
                    accion: 'Correo BonüGift 📧', detalle: 'Enviado a ' + to + ' · código ' + codigo + ' (' + montoTxt + ')', ip: 'backend'
                });
            }
        } catch (e) { console.warn('No se pudo registrar en auditoría:', e.message); }
        res.json({ success: true });
    } catch (error) {
        console.error('❌ Error send-gift-email:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

/* ========== [DINAMICA NAVIDAD 2026-11-11] Envío AUTOMÁTICO del código BonüGift ==========
   Dinámica 1 (Facebook):    seguir la página oficial + "me gusta" a la publicación → registrarse.
   Dinámica 2 (WhatsApp):    unirse al canal oficial de WhatsApp → registrarse.
   Al registrarse y declarar cualquiera de las 2, este endpoint:
     1) valida y bloquea duplicados (1 código por correo),
     2) respeta un tope total de códigos (BONUGIFT_MAX_CLAIMS, default 500) — "códigos limitados",
     3) genera un código BG-XXXX-XXXX compatible con la colección `bonugift` (caja dorada),
     4) ENVÍA SOLO el correo del código al cliente (correoBonuGiftHTMLServer),
     5) avisa a Alberto por WhatsApp y registra auditoría.
   Así Alberto ya NO necesita asignar el código a mano desde el Panel → Promoción. */
const claimGiftLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
    message: { success: false, error: 'Demasiados intentos. Intenta más tarde.' } });
function bonuGiftCodigoNavidad(){
    const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; /* sin I,L,O,0,1 (mismo criterio que el panel) */
    const seg = () => Array.from({ length: 4 }, () => abc[crypto.randomInt(abc.length)]).join('');
    return 'BG-' + seg() + '-' + seg();
}

/* [FIX-ENVIO 2026-11-17] Envío de correo BonüGift con 3 intentos — antes un solo fallo SMTP
   (Gmail rechaza la sesión, Render frío, timeout) perdía la tarjeta y el cliente jamás la recibía. */
async function enviarEmailBonuGiftReintentos(to, codigo, montoTxt, nombre, intentosMax) {
    if (!emailConfigurado || !emailTransporter) return { ok: false, error: 'Email no configurado en el servidor (EMAIL_USER/EMAIL_PASS)' };
    const n = intentosMax || 3;
    const html = correoBonuGiftHTMLServer(to, codigo, montoTxt, nombre);
    for (let i = 1; i <= n; i++) {
        try {
            await Promise.race([
                emailTransporter.sendMail({
                    from: '"Bonü Marketplace" <' + process.env.EMAIL_USER + '>',
                    to: to,
                    subject: '\u{1F381} Tu BonüGift de ' + montoTxt + ' — ¡Felicidades, ganaste tu Free Cash!',
                    html: html
                }),
                new Promise((_, rej) => setTimeout(() => rej(new Error('Email timeout')), 12000))
            ]);
            console.log('\u{1F4E7} BonüGift ' + codigo + ' enviada a ' + to + (i > 1 ? ' (intento ' + i + ')' : ''));
            return { ok: true };
        } catch (e) {
            console.warn('\u{1F4E7} Intento ' + i + '/' + n + ' falló para ' + to + ': ' + e.message);
            if (i < n) await new Promise(r => setTimeout(r, 2500));
            else return { ok: false, error: e.message };
        }
    }
    return { ok: false, error: 'sin intentos' };
}
app.post('/api/bonugift-claim', claimGiftLimiter, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        /* [FIX-ENVIO 2026-11-17] Ya NO se rechaza si el correo no está configurado: el código se crea
           SIEMPRE, se entrega en pantalla y queda marcado pendiente para el reenvío masivo. */
        const b = req.body || {};
        const email = String(b.email || '').trim().toLowerCase();
        const nombre = String(b.nombre || '').trim().substring(0, 60);
        const uid = String(b.uid || '').trim().substring(0, 64);
        /* [REGISTRO-DATOS 2026-11-18] Sin dinámicas: TODO registro recibe su BonüGift.
           'registro' es la etiqueta por defecto; facebook/whatsapp/tiktok siguen aceptándose por compatibilidad. */
        const telefono = String(b.telefono || '').trim().substring(0, 25);
        const direccion = String(b.direccion || '').trim().substring(0, 140);
        const dinamicaRaw = String(b.dinamica || '').trim().toLowerCase();
        const dinamica = ['facebook', 'whatsapp', 'tiktok', 'registro'].includes(dinamicaRaw) ? dinamicaRaw : 'registro';
        if (!isValidEmail(email)) return res.status(400).json({ success: false, error: 'Correo inválido' });

        /* [REGISTRO-DATOS 2026-11-18] INTERRUPTOR DEL CORREO: apagado por defecto — los códigos se entregan
           en pantalla y quedan PENDIENTES para el reenvío masivo. Cuando quieras mandar las promociones
           por correo, agrega BONUGIFT_ENVIAR_CORREO=on en Render → Environment (no hay que cambiar código). */
        const enviarCorreoRegistro = !['0', 'false', 'off', 'no', 'apagado'].includes(String(process.env.BONUGIFT_ENVIAR_CORREO || 'off').trim().toLowerCase());

        /* 1) Un solo código por correo */
        const claimRef = firestore.collection('bonugift_claims').doc(email.replace(/[^a-z0-9@._-]/g, '_'));
        const claimDoc = await claimRef.get();
        if (claimDoc.exists) {
            return res.status(200).json({ success: false, yaReclamado: true,
                error: 'Ese correo ya reclamó su BonüGift. Revisa tu bandeja (y spam) o escríbenos por WhatsApp.' });
        }

        /* 2) Códigos limitados */
        let maxClaims = 500;
        const mv = parseInt(process.env.BONUGIFT_MAX_CLAIMS, 10);
        if (mv > 0) maxClaims = mv;
        try {
            const todos = await firestore.collection('bonugift_claims').get();
            if (todos.size >= maxClaims) {
                return res.status(200).json({ success: false, agotado: true,
                    error: '¡Los códigos se han agotado! Sé el primero en enterarte de la próxima dinámica siguiéndonos en Facebook.' });
            }
        } catch (e) { console.warn('No se pudo contar bonugift_claims (sigo):', e.message); }

        /* 3) Código único compatible con la caja dorada (colección `bonugift`) */
        let codigo = null;
        for (let i = 0; i < 12; i++) {
            const c = bonuGiftCodigoNavidad();
            const ex = await firestore.collection('bonugift').doc(c).get();
            if (!ex.exists) { codigo = c; break; }
        }
        if (!codigo) return res.status(500).json({ success: false, error: 'No se pudo generar el código, intenta de nuevo' });

        /* [FIX-ENVIO 2026-11-17] ORDEN CORRECTO: guardar PRIMERO el código y el claim, responder AL INSTANTE
           y enviar el correo en segundo plano con reintentos. Antes se enviaba el correo primero: si el SMTP
           fallaba, el cliente se quedaba sin código, sin registro y sin tarjeta — nunca llegaba nada.
           Ahora el código EXISTE SIEMPRE, se muestra en pantalla y el correo sale por separado.
           [AUTO-ACTIVA 2026-11-18] Si el registro trae su cuenta (uid), el código queda ACTIVADO EN EL
           SERVIDOR y el saldo $1,000 se acredita AL MOMENTO: el cliente no depende de pegar el código
           ni de su conexión (antes la activación era una transacción en su navegador y algunos fallaban). */
        const montoTxt = formatCurrency(1000);
        const ahoraISO = new Date().toISOString();
        const autoActiva = !!uid;
        await firestore.collection('bonugift').doc(codigo).set({
            codigo: codigo, monto: 1000, estado: autoActiva ? 'activado' : 'disponible', lote: 'PROMO-NAVIDAD2026',
            creadoEn: ahoraISO, activadoPor: autoActiva ? uid : null,
            activadoEmail: autoActiva ? email : null, activadoEn: autoActiva ? ahoraISO : null,
            autoActivada: autoActiva ? true : null, dinamica: dinamica, reclamadoEmail: email
        });
        await claimRef.set({
            email: email, nombre: nombre, uid: uid || null, dinamica: dinamica,
            telefono: telefono || null, direccion: direccion || null,
            codigo: codigo, monto: 1000, fecha: ahoraISO,
            autoActivada: autoActiva ? true : null, saldoAcreditado: autoActiva ? 1000 : null,
            envioPendiente: !(enviarCorreoRegistro && emailConfigurado && emailTransporter)
        });
        if (autoActiva) {
            try {
                await firestore.collection('clientes').doc(uid).set({
                    cashbackBalance: admin.firestore.FieldValue.increment(1000),
                    promoBonuGift: { codigo: codigo, codigoEnviadoEn: ahoraISO }
                }, { merge: true });
            } catch (e) {
                /* Si no se pudo acreditar el saldo, el código vuelve a 'disponible' para que el
                   reenvío masivo (👥) lo active después y NADIE se quede sin su saldo. */
                console.warn('No se pudo acreditar saldo a ' + email + ' (código vuelve a disponible):', e.message);
                await firestore.collection('bonugift').doc(codigo).set({ estado: 'disponible', activadoPor: null, activadoEmail: null, activadoEn: null, autoActivada: null }, { merge: true }).catch(() => {});
                await claimRef.set({ autoActivada: false, saldoAcreditado: null, envioPendiente: true }, { merge: true }).catch(() => {});
            }
        }
        console.log(`🎁 BonüGift auto ${codigo} → ${email} (origen: ${dinamica}${telefono ? ', tel: ' + telefono : ''}${autoActiva ? ', ACTIVADA automática + saldo acreditado' : ''})`);

        /* [REGISTRO-DATOS 2026-11-18] Aviso a Alberto con la base de publicidad (WhatsApp CallMeBot siempre activo) */
        const avisoWhats = () => waEnviarCallMeBot('🎁 BONÜGIFT ASIGNADA — NUEVO REGISTRO EN BONÜ.COM\n\n🎯 Origen: ' + (dinamica === 'registro' ? 'Registro directo (sin dinámica)' : dinamica === 'facebook' ? '📘 Facebook' : dinamica === 'tiktok' ? '🎵 TikTok' : '💬 Canal de WhatsApp') + '\n👤 ' + waSanitizar(nombre || 'Cliente', 60) + '\n📧 ' + waSanitizar(email, 60) + (telefono ? '\n📱 ' + waSanitizar(telefono, 25) : '') + (direccion ? '\n🏠 ' + waSanitizar(direccion, 140) : '') + '\n💳 Código: ' + codigo + '\n💵 Monto: ' + montoTxt + (autoActiva ? '\n✅ ACTIVADA automática: saldo $1,000 ya acreditado en su cuenta' : '\n⏳ Sin cuenta vinculada: se activa al pegar el código') + (enviarCorreoRegistro ? '' : '\n⏳ Correo: pendiente (envío apagado, se manda con el reenvío masivo)') + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })).catch(() => {});

        if (enviarCorreoRegistro && emailConfigurado && emailTransporter) {
            /* Segundo plano: no frena el registro ni depende de que el SMTP responda rápido */
            (async () => {
                const r = await enviarEmailBonuGiftReintentos(email, codigo, montoTxt, nombre);
                if (r.ok) {
                    await claimRef.set({ envioPendiente: false }, { merge: true }).catch(() => {});
                    avisoWhats();
                    try {
                        await firestore.collection('auditoria').add({
                            fecha: new Date().toISOString(), admin: 'Auto (dinámica navideña)',
                            accion: 'BonüGift automática 🎁', detalle: dinamicaTxt(dinamica) + ' · ' + email + ' · código ' + codigo, ip: 'backend'
                        });
                    } catch (e) { console.warn('No se pudo registrar en auditoría:', e.message); }
                } else {
                    console.error('📧 BonüGift ' + codigo + ' queda PENDIENTE de envío a ' + email + ': ' + r.error);
                }
            })().catch(() => {});
            res.json({ success: true, codigo: codigo, emailEnProceso: true, autoActivada: autoActiva });
        } else {
            /* [REGISTRO-DATOS 2026-11-18] Correos pausados: aviso inmediato a Alberto + código pendiente para el envío futuro */
            avisoWhats();
            res.json({ success: true, codigo: codigo, emailEnProceso: false, correoPendiente: true, autoActivada: autoActiva, aviso: 'Código entregado en pantalla y guardado; el correo se enviará con las promociones futuras.' });
        }
    } catch (error) {
        console.error('❌ Error bonugift-claim:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});
function dinamicaTxt(d){ return d === 'facebook' ? '📘 Facebook' : (d === 'tiktok' ? '🎵 TikTok' : (d === 'whatsapp' ? '💬 WhatsApp' : String(d || '—'))); }

/* ========== [FIX-ENVIO 2026-11-17 + ATORADOS 2026-11-18] REENVÍO MASIVO ==========
   Busca: (a) reclamos con envioPendiente:true (reusa SU código ya creado), (b) clientes SIN código.
   Si el correo está apagado (EMAIL_PASS) NO se bloquea: crea/reusa los códigos igual y los deja
   listos para mandarse por WhatsApp desde el panel → 🆘 Atorados. Tanda máxima de 40 por clic. */
app.post('/api/bonugift-reenviar-pendientes', giftEmailLimiter, verificarAdmin, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        const TOPE = 40;
        const pendientes = [];

        const claimsSnap = await firestore.collection('bonugift_claims').where('envioPendiente', '==', true).limit(TOPE).get();
        /* [ATORADOS 2026-11-18] REUTILIZA el código que ya se creó en el registro (no genera duplicados)
           y SALTA a quienes ya activaron su BonüGift (ellos ya tienen su saldo; no se les reenvía nada). */
        for (const d of claimsSnap.docs) {
            const x = d.data();
            if (x.codigo) {
                try {
                    const bgDoc = await firestore.collection('bonugift').doc(x.codigo).get();
                    if (bgDoc.exists && bgDoc.data().estado === 'activado') {
                        await d.ref.set({ envioPendiente: false, resueltoEn: new Date().toISOString() }, { merge: true }).catch(() => {});
                        continue;
                    }
                } catch (e) { console.warn('No se pudo leer bonugift ' + x.codigo + ' (sigo):', e.message); }
            }
            pendientes.push({ email: x.email, nombre: x.nombre || '', uid: x.uid || '', telefono: x.telefono || null, direccion: x.direccion || null, codigo: x.codigo || null, dinamica: ['facebook','whatsapp','tiktok','registro'].includes(x.dinamica) ? x.dinamica : 'registro' });
        }

        /* [TODOS-SIN-CODIGO 2026-11-17] modo TODOS: con {todos:true} en el body se incluye a
           TODO cliente registrado sin código, aunque nunca haya declarado dinámica (se registra
           con dinamica 'registro'). Protección anti-doble-envío: si un correo ya tiene un
           reclamo con código ENTREGADO (envioPendiente:false), no se le manda otro. */
        const modoTodos = !!(req.body && req.body.todos);
        const conCodigoEntregado = new Set();
        try {
            const claimsCod = await firestore.collection('bonugift_claims').get();
            claimsCod.forEach(d => { const x = d.data(); if (x.codigo && x.envioPendiente === false && x.email) conCodigoEntregado.add(String(x.email).toLowerCase()); });
        } catch (e) { console.warn('No se pudo leer bonugift_claims para anti-duplicados (sigo):', e.message); }

        if (pendientes.length < TOPE) {
            const cliSnap = await firestore.collection('clientes').limit(500).get();
            const yaEnLista = new Set(pendientes.map(p => String(p.email || '').toLowerCase()));
            cliSnap.forEach(d => {
                const c = d.data();
                const pb = c.promoBonuGift || {};
                const declara = pb.dinamica || (pb.fb ? 'facebook' : '') || (pb.tiktok ? 'tiktok' : '') || (pb.whatsapp ? 'whatsapp' : '');
                const aplica = modoTodos ? (!pb.codigo && c.email) : (declara && !pb.codigo && c.email);
                if (aplica && !yaEnLista.has(String(c.email).toLowerCase()) && !conCodigoEntregado.has(String(c.email).toLowerCase())) {
                    pendientes.push({ email: c.email, nombre: c.nombre || '', uid: d.id, telefono: c.telefono || null, direccion: typeof c.direccion === 'string' ? String(c.direccion).substring(0, 140) : null, codigo: null, dinamica: ['facebook','whatsapp','tiktok','registro'].includes(declara) ? declara : 'registro' });
                }
            });
        }

        const total = pendientes.length;
        if (!total) return res.json({ success: true, modoTodos: modoTodos, procesados: 0, enviados: 0, fallidos: 0, restantes: 0, autoActivadas: 0, mensaje: modoTodos ? 'No hay ningún cliente sin código: todos ya tienen su BonüGift asignada.' : 'No hay nadie pendiente: todos los que se registraron ya tienen su BonüGift ACTIVADA con su saldo.' });
        /* [ATORADOS 2026-11-18] El correo YA NO es requisito: aunque Gmail esté sin configurar (EMAIL_PASS),
           los códigos se crean/reusan igual y quedan GUARDADOS para mandarse por WhatsApp desde
           el panel → 🆘 Atorados. Solo si el correo está disponible se intenta el envío por email. */
        const correoDisponible = !!(emailConfigurado && emailTransporter);

        let enviados = 0, fallidos = 0, preparados = 0, autoActivadas = 0;
        const detalles = [];
        for (const p of pendientes.slice(0, TOPE)) {
            try {
                /* Reusa el código del registro; solo genera uno nuevo si no tenía */
                let codigo = p.codigo || null;
                if (!codigo) {
                    for (let i = 0; i < 12; i++) {
                        const c = bonuGiftCodigoNavidad();
                        const ex = await firestore.collection('bonugift').doc(c).get();
                        if (!ex.exists) { codigo = c; break; }
                    }
                }
                if (!codigo) { fallidos++; detalles.push({ email: p.email, error: 'no se pudo generar el código' }); continue; }
                const montoTxt = formatCurrency(1000);
                /* [AUTO-ACTIVA 2026-11-18] Si sabemos su cuenta (uid) y el código NO está activado,
                   queda ACTIVADO EN EL SERVIDOR y su saldo $1,000 se acredita AL MOMENTO: el cliente
                   ya puede comprar sin pegar nada. Si ya estaba activado, no se acredita dos veces. */
                let yaActivado = false;
                try {
                    const bgAhora = await firestore.collection('bonugift').doc(codigo).get();
                    yaActivado = bgAhora.exists && bgAhora.data().estado === 'activado';
                } catch (e) { console.warn('No se pudo releer bonugift ' + codigo + ' (sigo):', e.message); }
                const autoActiva = !!p.uid && !yaActivado;
                await firestore.collection('bonugift').doc(codigo).set({
                    codigo: codigo, monto: 1000, estado: autoActiva ? 'activado' : 'disponible', lote: 'PROMO-NAVIDAD2026',
                    creadoEn: new Date().toISOString(),
                    activadoPor: autoActiva ? (p.uid || null) : null, activadoEmail: autoActiva ? (p.email || null) : null, activadoEn: autoActiva ? new Date().toISOString() : null,
                    autoActivada: autoActiva ? true : null,
                    dinamica: p.dinamica, reclamadoEmail: p.email, reenviadoPor: (req.user && req.user.email) || 'admin'
                }, { merge: true });
                const cRef = firestore.collection('bonugift_claims').doc(String(p.email).replace(/[^a-z0-9@._-]/g, '_'));
                const claimData = {
                    email: p.email, nombre: p.nombre, uid: p.uid || null, dinamica: p.dinamica,
                    telefono: p.telefono || null, direccion: p.direccion || null,
                    codigo: codigo, monto: 1000,
                    autoActivada: autoActiva ? true : null, saldoAcreditado: autoActiva ? 1000 : null,
                    envioPendiente: yaActivado ? false : true,
                    reenviadoEn: new Date().toISOString()
                };
                if (!p.codigo) claimData.fecha = new Date().toISOString();
                await cRef.set(claimData, { merge: true });
                if (autoActiva) {
                    try {
                        await firestore.collection('clientes').doc(p.uid).set({
                            cashbackBalance: admin.firestore.FieldValue.increment(1000),
                            promoBonuGift: { codigo: codigo, codigoEnviadoEn: new Date().toISOString() }
                        }, { merge: true });
                        autoActivadas++;
                    } catch (e) {
                        /* Si el crédito del saldo falla, el código vuelve a 'disponible' para no perder a nadie */
                        console.warn('No se pudo acreditar saldo a ' + p.email + ' (código vuelve a disponible):', e.message);
                        await firestore.collection('bonugift').doc(codigo).set({ estado: 'disponible', activadoPor: null, activadoEmail: null, activadoEn: null, autoActivada: null }, { merge: true }).catch(() => {});
                        await cRef.set({ autoActivada: false, saldoAcreditado: null, envioPendiente: true }, { merge: true }).catch(() => {});
                        fallidos++; detalles.push({ email: p.email, codigo: codigo, error: 'no se pudo acreditar el saldo: ' + e.message });
                        continue;
                    }
                }
                if (p.uid) {
                    await firestore.collection('clientes').doc(p.uid).set({ promoBonuGift: { codigo: codigo, codigoEnviadoEn: new Date().toISOString() } }, { merge: true }).catch(() => {});
                }
                if (correoDisponible) {
                    const r = await enviarEmailBonuGiftReintentos(p.email, codigo, montoTxt, (p.nombre || '').split(' ')[0]);
                    if (r.ok) { enviados++; await cRef.set({ envioPendiente: false }, { merge: true }).catch(() => {}); }
                    else { fallidos++; detalles.push({ email: p.email, codigo: codigo, error: r.error }); }
                } else if (autoActiva) {
                    /* Activada automática: no hace falta que Alberto mande nada — su saldo ya quedó */
                    detalles.push({ email: p.email, codigo: codigo, ok: true, detalle: 'Activada automática: saldo $1,000 ya acreditado en su cuenta' });
                } else {
                    preparados++;
                    detalles.push({ email: p.email, codigo: codigo, error: 'Correo apagado (EMAIL_PASS) — mándalo por WhatsApp desde 🆘 Atorados' });
                }
            } catch (e) { fallidos++; detalles.push({ email: p.email, error: e.message }); }
        }
        waEnviarCallMeBot((modoTodos ? '👥 BONÜGIFT — ENVÍO A TODOS SIN CÓDIGO' : '📤 REENVÍO BONÜGIFT A PENDIENTES') + '\n✅ Correos enviados: ' + enviados + '\n⚡ Activadas automáticas (saldo acreditado): ' + autoActivadas + (preparados ? '\n🆘 Listos para WhatsApp: ' + preparados : '') + '\n⚠️ Fallidas: ' + fallidos + (correoDisponible ? '' : '\n📴 Correo apagado: códigos guardados, mándalos con 🆘 Atorados') + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })).catch(() => {});
        res.json({ success: true, modoTodos: modoTodos, procesados: Math.min(total, TOPE), enviados: enviados, fallidos: fallidos, preparados: preparados, autoActivadas: autoActivadas, correoApagado: !correoDisponible, restantes: Math.max(0, total - Math.min(total, TOPE)), detalles: detalles });
    } catch (error) {
        console.error('❌ Error reenviar-pendientes:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

/* ========== [PANEL-SERVIDOR 2026-11-18] DATOS DEL PANEL BONÜGIFT LEÍDOS POR EL SERVIDOR ==========
   Las reglas de seguridad de Firestore bloquean las lecturas directas del navegador
   ("Missing or insufficient permissions") al abrir 🆘 Atorados o la tabla de participantes.
   El servidor usa la SDK de Admin, que NO depende de esas reglas: el panel pide estos
   datos con el token de admin y muestra la lista igual que siempre. */
app.get('/api/bonugift-panel-promo', verificarAdmin, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        const [cliSnap, bgSnap] = await Promise.all([
            firestore.collection('clientes').limit(800).get(),
            firestore.collection('bonugift').limit(500).get()
        ]);
        const clientes = [];
        cliSnap.forEach(d => clientes.push(Object.assign({ uid: d.id }, d.data())));
        const codigos = [];
        bgSnap.forEach(d => codigos.push(Object.assign({ id: d.id }, d.data())));
        res.json({ success: true, clientes: clientes, codigos: codigos });
    } catch (e) {
        console.error('❌ Error bonugift-panel-promo:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/bonugift-atorados', verificarAdmin, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        const [claimsSnap, cliSnap, bgSnap] = await Promise.all([
            firestore.collection('bonugift_claims').get(),
            firestore.collection('clientes').limit(800).get(),
            firestore.collection('bonugift').limit(1000).get()
        ]);
        const estadoCod = {};
        bgSnap.forEach(d => { estadoCod[d.id] = (d.data() || {}).estado || ''; });
        const reclamoEmails = new Set();
        const lista = [];
        claimsSnap.forEach(d => {
            const x = d.data() || {};
            if (x.email) reclamoEmails.add(String(x.email).toLowerCase());
            const cod = x.codigo || '';
            /* ya activó su regalo: no está atorado, no se lista */
            if (cod && estadoCod[cod] === 'activado') return;
            lista.push({ fuente: 'registro', nombre: x.nombre || '', email: x.email || '', telefono: x.telefono || '', direccion: x.direccion || '', codigo: cod, estado: cod ? (estadoCod[cod] || 'disponible') : '', envioPendiente: x.envioPendiente !== false, fecha: x.fecha || '' });
        });
        cliSnap.forEach(d => {
            const c = d.data() || {};
            const em = String(c.email || '').toLowerCase();
            if (!em || reclamoEmails.has(em)) return;
            if ((c.promoBonuGift || {}).codigo) return;
            lista.push({ fuente: 'cliente', nombre: c.nombre || '', email: c.email || '', telefono: c.telefono || '', direccion: (typeof c.direccion === 'string' ? c.direccion : ''), codigo: '', estado: '', envioPendiente: true, fecha: c.fechaRegistro || '' });
        });
        lista.sort((a, b) => ((b.codigo ? 1 : 0) - (a.codigo ? 1 : 0)) || String(b.fecha || '').localeCompare(String(a.fecha || '')));
        res.json({ success: true, total: lista.length, lista: lista.slice(0, 400) });
    } catch (e) {
        console.error('❌ Error bonugift-atorados:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ========== [LISTA-TODO 2026-11-19] CADA BONÜGIFT PARA EL PANEL ==========
   El dueño del sitio pidió ver CADA BonüGift: las que se están activando (activadas,
   con quién y cuándo) y las que NO SE ENTREGARON BIEN (ya tienen dueño pero siguen
   'disponible' → el cliente las tiene pero su saldo NO funciona al pagar), más el
   inventario sin dueño. Todo en UNA lista con botón de activar desde ahí. */
app.get('/api/bonugift-codigos', verificarAdmin, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        const [bgSnap, claimsSnap, cliSnap] = await Promise.all([
            firestore.collection('bonugift').limit(1000).get(),
            firestore.collection('bonugift_claims').get(),
            firestore.collection('clientes').limit(800).get()
        ]);
        /* Dueño por código: primero el reclamo del registro (tiene envioPendiente del correo),
           después el doc de cliente si el reclamo no lo trajo */
        const duenioPorCodigo = new Map();
        claimsSnap.forEach(d => { const x = d.data() || {}; if (x.codigo) duenioPorCodigo.set(String(x.codigo).toUpperCase(), { nombre: x.nombre || '', email: x.email || '', telefono: x.telefono || '', uid: x.uid || '', envioPendiente: x.envioPendiente !== false, fecha: x.fecha || '' }); });
        cliSnap.forEach(d => { const c = d.data() || {}; const cod = (c.promoBonuGift || {}).codigo; if (cod && !duenioPorCodigo.has(String(cod).toUpperCase())) duenioPorCodigo.set(String(cod).toUpperCase(), { nombre: c.nombre || '', email: c.email || '', telefono: c.telefono || '', uid: d.id, envioPendiente: true, fecha: c.fechaRegistro || '' }); });
        const lista = [];
        bgSnap.forEach(d => {
            const x = d.data() || {};
            const duenio = duenioPorCodigo.get(String(d.id).toUpperCase()) || null;
            const activada = x.estado === 'activado';
            const situacion = activada ? 'activada' : (duenio ? 'sin-entregar' : 'inventario');
            lista.push({
                codigo: d.id,
                monto: Number(x.monto) || 0,
                estado: x.estado || 'disponible',
                duenio: duenio,
                envioPendiente: duenio ? (duenio.envioPendiente !== false) : null,
                activadoEmail: x.activadoEmail || null,
                activadoEn: x.activadoEn || null,
                lote: x.lote || '',
                situacion: situacion,
                fecha: x.activadoEn || (duenio && duenio.fecha) || ''
            });
        });
        const ordenS = { 'sin-entregar': 0, 'activada': 1, 'inventario': 2 };
        lista.sort((a, b) => (ordenS[a.situacion] - ordenS[b.situacion]) || String(b.fecha || '').localeCompare(String(a.fecha || '')));
        res.json({
            success: true,
            total: lista.length,
            activadas: lista.filter(x => x.situacion === 'activada').length,
            sinEntregar: lista.filter(x => x.situacion === 'sin-entregar').length,
            inventario: lista.filter(x => x.situacion === 'inventario').length,
            lista: lista.slice(0, 600)
        });
    } catch (e) {
        console.error('❌ Error bonugift-codigos:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ========== [MARKETING 2026-11-19] LISTAS DE CORREOS Y TELÉFONOS PARA CAMPAÑAS ==========
   El dueño pidió: una lista con TODOS los correos con los que se registra la gente,
   con casilla para marcar a quien ya le mandó (o le va a mandar) publicidad por
   correo; y lo mismo con los teléfonos para sus campañas de WhatsApp.
   Las casillas se GUARDAN en la base para que queden marcadas aunque recargue la
   página o cambie de computadora: clientes.mkCorreo / clientes.mkWhatsapp, y para
   reclamos de la promoción que no tienen doc de cliente → marketing_marcas/{email}. */
app.get('/api/admin/marketing-contactos', verificarAdmin, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        const [cliSnap, claimsSnap, marcasSnap] = await Promise.all([
            firestore.collection('clientes').limit(1000).get(),
            firestore.collection('bonugift_claims').get(),
            firestore.collection('marketing_marcas').get()
        ]);
        const marcas = {};
        marcasSnap.forEach(d => { marcas[d.id] = d.data() || {}; });
        const vistosEmail = new Set();
        const contactos = [];
        cliSnap.forEach(d => {
            const c = d.data() || {};
            const em = String(c.email || '').toLowerCase().trim();
            if (em) vistosEmail.add(em);
            contactos.push({
                id: d.id,
                fuente: 'cliente',
                nombre: c.nombre || '',
                email: em,
                telefono: String(c.telefono || '').trim(),
                fecha: c.fechaRegistro || c.fechaCreacion || '',
                aceptaMarketing: c.aceptaMarketing !== false,
                mkCorreo: !!c.mkCorreo,
                mkWhatsapp: !!c.mkWhatsapp,
                saldo: Number(c.cashbackBalance) || 0,
                tieneGift: !!(c.promoBonuGift || {}).codigo
            });
        });
        claimsSnap.forEach(d => {
            const x = d.data() || {};
            const em = String(x.email || '').toLowerCase().trim();
            if (!em || vistosEmail.has(em)) return;
            vistosEmail.add(em);
            const m = marcas[em] || {};
            contactos.push({
                id: 'claim:' + em,
                fuente: 'claim',
                nombre: x.nombre || '',
                email: em,
                telefono: String(x.telefono || '').trim(),
                fecha: x.fecha || '',
                aceptaMarketing: true,
                mkCorreo: !!m.mkCorreo,
                mkWhatsapp: !!m.mkWhatsapp,
                saldo: 0,
                tieneGift: !!x.codigo
            });
        });
        contactos.sort((a, b) => String(b.fecha || '').localeCompare(String(a.fecha || '')) || String(a.nombre || '').localeCompare(String(b.nombre || '')));
        res.json({
            success: true,
            total: contactos.length,
            conEmail: contactos.filter(c => c.email).length,
            conTelefono: contactos.filter(c => c.telefono).length,
            marcadosCorreo: contactos.filter(c => c.mkCorreo).length,
            marcadosWhatsapp: contactos.filter(c => c.mkWhatsapp).length,
            contactos: contactos.slice(0, 1200)
        });
    } catch (e) {
        console.error('❌ Error marketing-contactos:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/admin/marketing-marcar', giftEmailLimiter, verificarAdmin, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        const b = req.body || {};
        const tipo = b.tipo === 'whatsapp' ? 'whatsapp' : 'correo';
        const campo = tipo === 'whatsapp' ? 'mkWhatsapp' : 'mkCorreo';
        const marcado = !!b.marcado;
        const ids = Array.isArray(b.ids) ? b.ids.slice(0, 1200).map(x => String(x)) : (b.id ? [String(b.id)] : []);
        if (!ids.length) return res.status(400).json({ success: false, error: 'Falta el id del contacto' });
        const hoy = new Date().toISOString();
        let actualizados = 0;
        /* Firestore admite máx. 500 escrituras por lote: se hacen tandas de 400 */
        for (let i = 0; i < ids.length; i += 400) {
            const tanda = ids.slice(i, i + 400);
            const batch = firestore.batch();
            tanda.forEach(id => {
                if (id.startsWith('claim:')) {
                    const em = id.substring(6).toLowerCase().trim();
                    if (!em) return;
                    batch.set(firestore.collection('marketing_marcas').doc(em), { email: em, [campo]: marcado, mkActualizado: hoy }, { merge: true });
                } else {
                    batch.set(firestore.collection('clientes').doc(id), { [campo]: marcado, mkActualizado: hoy }, { merge: true });
                }
                actualizados++;
            });
            await batch.commit();
        }
        console.log(`📣 Marketing: ${marcado ? 'MARCADOS' : 'DESMARCADOS'} ${actualizados} contactos (${tipo})`);
        res.json({ success: true, actualizados: actualizados, tipo: tipo, marcado: marcado });
    } catch (e) {
        console.error('❌ Error marketing-marcar:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ========== [AUTO-TODO 2026-11-18] ACTIVACIÓN 100% EN EL SERVIDOR ==========
   CAUSA DE LAS 8 SIN ACTIVARSE: la activación de respaldo se hacía con una transacción
   DEL NAVEGADOR sobre `bonugift` y `clientes`, y las reglas de seguridad de Firestore
   la bloquean ("Missing or insufficient permissions" al ESCRIBIR): el código quedaba
   'disponible' para siempre aunque el cliente estuviera registrado.
   SOLUCIÓN: el cliente pide esta ruta y la SDK de Admin (que ignora esas reglas) activa
   el código y acredita el saldo AQUÍ. Solo activa códigos VINCULADOS al propio cliente
   (su reclamo, su correo o su doc de cliente): nadie puede activar el código de otro
   ni códigos de inventario sin asignar. Las de $2,000 siguen pidiendo dirección EUA. */
function bgVinculoPropio(code, email, uid, claimData, cliData) {
    const em = String(email || '').toLowerCase();
    if (code.reclamadoEmail && em && String(code.reclamadoEmail).toLowerCase() === em) return true;
    if (claimData && claimData.codigo && String(claimData.codigo).toUpperCase() === String(code.codigo || '').toUpperCase()) return true;
    if (cliData && (cliData.promoBonuGift || {}).codigo && String((cliData.promoBonuGift || {}).codigo).toUpperCase() === String(code.codigo || '').toUpperCase()) return true;
    return false;
}
app.post('/api/bonugift-activar', claimGiftLimiter, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        const b = req.body || {};
        const codigo = String(b.codigo || '').trim().toUpperCase().replace(/\s+/g, '');
        const email = String(b.email || '').trim().toLowerCase();
        let uid = String(b.uid || '').trim().substring(0, 64);
        if (!codigo) return res.status(400).json({ success: false, error: 'Falta el código' });
        if (!uid && !email) return res.status(400).json({ success: false, error: 'Inicia sesión para activar tu BonüGift' });
        const claimId = email ? email.replace(/[^a-z0-9@._-]/g, '_') : null;
        const [bgSnap, claimSnap, cliSnap] = await Promise.all([
            firestore.collection('bonugift').doc(codigo).get(),
            claimId ? firestore.collection('bonugift_claims').doc(claimId).get().catch(() => null) : Promise.resolve(null),
            uid ? firestore.collection('clientes').doc(uid).get().catch(() => null) : Promise.resolve(null)
        ]);
        if (!bgSnap.exists) return res.status(404).json({ success: false, error: 'Ese código no existe. Revisa que esté bien escrito.' });
        const code = Object.assign({ codigo: codigo }, bgSnap.data() || {});
        const claimData = (claimSnap && claimSnap.exists) ? claimSnap.data() : null;
        const cliData = (cliSnap && cliSnap.exists) ? cliSnap.data() : null;
        if (!uid && claimData && claimData.uid) uid = String(claimData.uid).substring(0, 64);
        /* Ya activada: si es SU cuenta, es la activación automática del registro — OK sin doble crédito */
        if (code.estado === 'activado') {
            const propioYa = (code.activadoPor && code.activadoPor === uid)
                || (code.activadoEmail && email && String(code.activadoEmail).toLowerCase() === email)
                || bgVinculoPropio(code, email, uid, claimData, cliData);
            if (!propioYa) return res.status(403).json({ success: false, error: 'Ese código ya fue activado por otra cuenta.' });
            return res.json({ success: true, codigo: codigo, monto: code.monto, yaEstaba: true });
        }
        if (!bgVinculoPropio(code, email, uid, claimData, cliData)) {
            return res.status(403).json({ success: false, error: 'Este código no está asignado a tu cuenta. Escríbenos por WhatsApp y lo conectamos.' });
        }
        if (Number(code.monto) === 2000 && !(b.direccionEUA && typeof b.direccionEUA === 'object' && b.direccionEUA.pais)) {
            return res.json({ success: false, needsEUA: true, error: 'Las BonüGift de $2,000 MXN se activan solo con dirección en EUA.' });
        }
        const montoCred = Number(code.monto) > 0 ? Number(code.monto) : 1000;
        await firestore.runTransaction(async (tx) => {
            const re = await tx.get(bgSnap.ref);
            if (!re.exists) throw new Error('Ese código no existe.');
            const d2 = re.data() || {};
            if (d2.estado === 'activado' && !((d2.activadoPor && d2.activadoPor === uid) || (d2.activadoEmail && email && String(d2.activadoEmail).toLowerCase() === email))) {
                throw new Error('Ese código ya fue activado por otra cuenta.');
            }
            const activarAhora = d2.estado !== 'activado';
            tx.update(bgSnap.ref, Object.assign({
                estado: 'activado',
                activadoPor: d2.activadoPor || uid || null,
                activadoEmail: d2.activadoEmail || email || null,
                activadoEn: d2.activadoEn || new Date().toISOString(),
                autoActivada: true
            }, b.direccionEUA ? { direccion: b.direccionEUA } : {}));
            /* Crédito UNA sola vez: solo si esta pasada lo activó */
            if (activarAhora && uid) {
                tx.set(firestore.collection('clientes').doc(uid), { cashbackBalance: admin.firestore.FieldValue.increment(montoCred) }, { merge: true });
            }
            if (activarAhora && claimId) {
                tx.set(firestore.collection('bonugift_claims').doc(claimId), { autoActivada: true, saldoAcreditado: montoCred, envioPendiente: false }, { merge: true });
            }
        });
        console.log('⚡ BonüGift ' + codigo + ' ACTIVADA vía servidor para ' + (email || uid) + ' (saldo +' + montoCred + ')');
        res.json({ success: true, codigo: codigo, monto: code.monto, yaEstaba: false, saldoAcreditado: montoCred });
    } catch (e) {
        console.error('❌ Error bonugift-activar:', e.message);
        res.status(400).json({ success: false, error: e.message });
    }
});

/* ========== [AUTO-TODO 2026-11-18] BOTÓN ⚡ DEL PANEL: ACTIVAR TODAS LAS PENDIENTES ==========
   Busca TODO código 'disponible' que YA TENGA DUEÑO (aparece en bonugift_claims o en
   clientes.promoBonuGift.codigo) y lo activa con transacción: estado 'activado' + saldo
   $1,000 acreditado UNA SOLA VEZ a su cuenta. Los códigos sin dueño (inventario sin
   asignar) NO se tocan. Arregla de una sola pasada las atoradas de la lista 🆘. */
app.post('/api/bonugift-activar-todas', giftEmailLimiter, verificarAdmin, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        const [bgSnap, claimsSnap, cliSnap] = await Promise.all([
            firestore.collection('bonugift').limit(1000).get(),
            firestore.collection('bonugift_claims').get(),
            firestore.collection('clientes').limit(800).get()
        ]);
        /* Dueño por código: primero el reclamo del registro (email+uid), luego el doc de cliente */
        const duenioPorCodigo = new Map();
        claimsSnap.forEach(d => { const x = d.data() || {}; if (x.codigo) duenioPorCodigo.set(String(x.codigo).toUpperCase(), { email: x.email || '', uid: x.uid || '', nombre: x.nombre || '' }); });
        cliSnap.forEach(d => { const c = d.data() || {}; const cod = (c.promoBonuGift || {}).codigo; if (cod && !duenioPorCodigo.has(String(cod).toUpperCase())) duenioPorCodigo.set(String(cod).toUpperCase(), { email: c.email || '', uid: d.id, nombre: c.nombre || '' }); });
        const activadas = [], saltadas = [], fallidas = [];
        let nSalt = 0, nFall = 0;
        for (const docB of bgSnap.docs) {
            const code = docB.data() || {};
            if (code.estado === 'activado') continue;
            const duenio = duenioPorCodigo.get(String(docB.id).toUpperCase()) || null;
            if (!duenio || (!duenio.uid && !duenio.email)) {
                nSalt++;
                if (saltadas.length < 60) saltadas.push({ codigo: docB.id, motivo: 'sin dueño conocido (inventario sin asignar)' });
                continue;
            }
            try {
                await firestore.runTransaction(async (tx) => {
                    const re = await tx.get(docB.ref);
                    if (!re.exists) throw new Error('ya no existe');
                    const d2 = re.data() || {};
                    if (d2.estado === 'activado') throw new Error('ya estaba activada');
                    const montoCred = Number(d2.monto) > 0 ? Number(d2.monto) : 1000;
                    tx.update(docB.ref, { estado: 'activado', activadoPor: duenio.uid || null, activadoEmail: duenio.email || null, activadoEn: new Date().toISOString(), autoActivada: true });
                    if (duenio.uid) tx.set(firestore.collection('clientes').doc(duenio.uid), { cashbackBalance: admin.firestore.FieldValue.increment(montoCred) }, { merge: true });
                    const claimId = String(duenio.email || '').toLowerCase().replace(/[^a-z0-9@._-]/g, '_');
                    if (claimId) tx.set(firestore.collection('bonugift_claims').doc(claimId), { codigo: docB.id, monto: montoCred, autoActivada: true, saldoAcreditado: montoCred, envioPendiente: false }, { merge: true });
                });
                if (activadas.length < 60) activadas.push({ codigo: docB.id, email: duenio.email, uid: duenio.uid });
            } catch (e2) {
                if (/ya estaba activada/.test(String(e2.message))) { nSalt++; if (saltadas.length < 60) saltadas.push({ codigo: docB.id, motivo: 'ya estaba activada' }); }
                else { nFall++; if (fallidas.length < 60) fallidas.push({ codigo: docB.id, email: duenio.email, error: e2.message }); }
            }
        }
        waEnviarCallMeBot('⚡ BONÜGIFT — ACTIVACIÓN MASIVA DESDE EL PANEL\n✅ Activadas ahora: ' + activadas.length + ' (saldo acreditado a cada cuenta)\n⏭️ Omitidas: ' + nSalt + ' (inventario sin dueño o ya activadas)\n⚠️ Fallidas: ' + nFall + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })).catch(() => {});
        console.log('⚡ activar-todas: ' + activadas.length + ' activadas, ' + nSalt + ' omitidas, ' + nFall + ' fallidas');
        res.json({ success: true, totalActivadas: activadas.length, activadas: activadas, totalSaltadas: nSalt, saltadas: saltadas, totalFallidas: nFall, fallidas: fallidas });
    } catch (e) {
        console.error('❌ Error bonugift-activar-todas:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ========== [SALDO-SERVIDOR 2026-11-18] EL SALDO LO LEE EL SERVIDOR ==========
   Los clientes NO veían su saldo aunque el servidor ya lo hubiera acreditado:
   la página leía clientes/{uid} desde el NAVEGADOR y las reglas de Firestore
   bloqueaban esa lectura (el mismo problema que tenía el panel). Ahora la página
   pide su saldo AQUÍ con su token: el servidor lo lee con Admin y responde siempre. */
app.get('/api/bonugift-saldo', verificarAuthOpcional, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        if (!req.user || !req.user.uid) return res.status(401).json({ success: false, error: 'Inicia sesión para ver tu saldo' });
        const s = await firestore.collection('clientes').doc(req.user.uid).get();
        const d = s.exists ? (s.data() || {}) : {};
        const codigo = (d.promoBonuGift || {}).codigo || null;
        let estado = null;
        if (codigo) {
            const bg = await firestore.collection('bonugift').doc(String(codigo)).get().catch(() => null);
            estado = bg && bg.exists ? ((bg.data() || {}).estado || null) : null;
        }
        res.json({ success: true, uid: req.user.uid, saldo: Number(d.cashbackBalance) || 0, codigo: codigo, estado: estado, promoBonuGift: d.promoBonuGift || null, likes: Array.isArray(d.likes) ? d.likes.slice(0, 50) : [] });
    } catch (e) {
        console.error('❌ Error bonugift-saldo:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ========== [ACTIVAR-CLIENTE 2026-11-18] BOTÓN «ACTIVAR BONÜGIFT» POR PERSONA ==========
   La lista de registrados del panel tiene un botón por persona: el servidor busca
   su código (cliente → reclamo → bonugift por correo) o CREA uno nuevo, lo deja
   ACTIVADO y acredita el saldo UNA SOLA VEZ (transacción). Con esto ningún registro
   se queda sin su BonüGift aunque todo lo demás haya fallado. Devuelve nombre,
   correo y teléfono para que el panel abra WhatsApp con el mensaje listo. */
app.post('/api/bonugift-activar-cliente', giftEmailLimiter, verificarAdmin, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Base de datos no disponible en el servidor' });
        const b = req.body || {};
        const uidQ = String(b.uid || '').trim().substring(0, 64);
        const emailQ = String(b.email || '').trim().toLowerCase();
        if (!uidQ && !emailQ) return res.status(400).json({ success: false, error: 'Falta el uid o el correo del cliente' });

        /* 1) Documento del cliente: por uid, o buscándolo por correo */
        let cliRef = null, cli = null;
        if (uidQ) {
            const s = await firestore.collection('clientes').doc(uidQ).get();
            if (s.exists) { cliRef = s.ref; cli = s.data() || {}; }
        }
        if (!cli && emailQ) {
            const q = await firestore.collection('clientes').where('email', '==', emailQ).limit(1).get();
            if (!q.empty) { cliRef = q.docs[0].ref; cli = q.docs[0].data() || {}; }
        }
        /* 2) Su reclamo del registro (si existe) */
        const claimId = emailQ ? emailQ.replace(/[^a-z0-9@._-]/g, '_') : (cli ? String(cli.email || '').toLowerCase().replace(/[^a-z0-9@._-]/g, '_') : null);
        let claim = null;
        if (claimId) {
            const s = await firestore.collection('bonugift_claims').doc(claimId).get().catch(() => null);
            claim = s && s.exists ? (s.data() || {}) : null;
        }
        const uidFinal = uidQ || (cliRef ? cliRef.id : null) || (claim && claim.uid) || null;
        const emailFinal = emailQ || String((cli && cli.email) || (claim && claim.email) || '').toLowerCase();

        /* 3) Su código: cliente → reclamo → bonugift por correo → crear uno nuevo */
        let codigo = String((cli && (cli.promoBonuGift || {}).codigo) || (claim && claim.codigo) || '').toUpperCase() || null;
        if (!codigo && emailFinal) {
            const q = await firestore.collection('bonugift').where('reclamadoEmail', '==', emailFinal).limit(1).get().catch(() => null);
            if (q && !q.empty) codigo = q.docs[0].id;
        }
        let creadoNuevo = false;
        if (!codigo) {
            for (let i = 0; i < 12; i++) {
                const c = bonuGiftCodigoNavidad();
                const ex = await firestore.collection('bonugift').doc(c).get();
                if (!ex.exists) { codigo = c; creadoNuevo = true; break; }
            }
            if (!codigo) return res.status(500).json({ success: false, error: 'No se pudo generar un código nuevo, intenta de nuevo' });
        }

        /* 4) Activar + acreditar UNA sola vez (transacción server-side) */
        const bgRef = firestore.collection('bonugift').doc(codigo);
        const montoCred = 1000;
        const ahoraISO = new Date().toISOString();
        let activadoAhora = false;
        await firestore.runTransaction(async (tx) => {
            const re = await tx.get(bgRef);
            const d2 = re.exists ? (re.data() || {}) : {};
            const activarAhora = (d2.estado || '') !== 'activado';
            const montoReal = Number(d2.monto) > 0 ? Number(d2.monto) : montoCred;
            tx.set(bgRef, {
                codigo: codigo, monto: montoReal, estado: 'activado',
                lote: d2.lote || 'PROMO-NAVIDAD2026',
                creadoEn: d2.creadoEn || ahoraISO,
                activadoPor: d2.activadoPor || uidFinal || null,
                activadoEmail: d2.activadoEmail || emailFinal || null,
                activadoEn: d2.activadoEn || ahoraISO,
                autoActivada: true,
                dinamica: d2.dinamica || (claim && claim.dinamica) || 'registro',
                reclamadoEmail: d2.reclamadoEmail || emailFinal || null,
                rescatadoPor: (req.user && req.user.email) || 'admin', rescatadoEn: ahoraISO
            }, { merge: true });
            if (uidFinal) {
                const cliUpd = { promoBonuGift: Object.assign({}, (cli && cli.promoBonuGift) || {}, { codigo: codigo, codigoEnviadoEn: ((cli && cli.promoBonuGift) || {}).codigoEnviadoEn || ahoraISO }) };
                /* Crédito SOLO si esta pasada lo activó: si ya estaba 'activado', su saldo ya lo incluyen */
                if (activarAhora) cliUpd.cashbackBalance = admin.firestore.FieldValue.increment(montoReal);
                tx.set(firestore.collection('clientes').doc(uidFinal), cliUpd, { merge: true });
            }
            if (claimId) {
                const claimUpd = { codigo: codigo, monto: montoReal, envioPendiente: false, rescatadoEn: ahoraISO };
                if (activarAhora) { claimUpd.autoActivada = true; claimUpd.saldoAcreditado = montoReal; }
                tx.set(firestore.collection('bonugift_claims').doc(claimId), claimUpd, { merge: true });
            }
            activadoAhora = activarAhora;
        });
        const nombre = (cli && cli.nombre) || (claim && claim.nombre) || '';
        const telefono = (cli && cli.telefono) || (claim && claim.telefono) || '';
        const saldoNuevo = Number((cli && cli.cashbackBalance) || 0) + (activadoAhora ? montoCred : 0);
        waEnviarCallMeBot('⚡ BONÜGIFT ACTIVADA DESDE EL PANEL\n👤 ' + waSanitizar(nombre || 'Cliente', 60) + '\n📧 ' + waSanitizar(emailFinal, 60) + '\n💳 Código: ' + codigo + (creadoNuevo ? ' (NUEVO)' : '') + '\n✅ ' + (activadoAhora ? 'ACTIVADA ahora — saldo $1,000 acreditado' : 'Ya estaba activada (sin doble crédito)') + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })).catch(() => {});
        console.log('⚡ activar-cliente ' + codigo + ' → ' + emailFinal + (activadoAhora ? ' (activada + saldo)' : ' (ya estaba)'));
        res.json({ success: true, codigo: codigo, monto: montoCred, creadoNuevo: creadoNuevo, yaEstaba: !activadoAhora, activadoAhora: activadoAhora, nombre: nombre, email: emailFinal, telefono: telefono, saldo: saldoNuevo });
    } catch (e) {
        console.error('❌ Error bonugift-activar-cliente:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

/* Aviso admin (mensaje libre) — protegido con token de administrador */
app.post('/api/whatsapp', waLimiter, verificarAdmin, async (req, res) => {
    try {
        const msg = waSanitizar(req.body && req.body.msg, 1400);
        if(!msg) return res.status(400).json({ success: false, error: 'Falta el mensaje' });
        const r = await waEnviarCallMeBot(msg);
        if(!r.ok) return res.status(502).json({ success: false, configurado: waConfigurado, error: r.error || ('CallMeBot respondió ' + r.status) });
        res.json({ success: true, via: 'callmebot' });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* Aviso público de registro/dinámica (rate-limited, mensaje con plantilla fija) */
app.post('/api/notify-register', waLimiter, async (req, res) => {
    try {
        if(!waConfigurado) return res.json({ success: false, configurado: false, error: 'WhatsApp no configurado en el servidor' });
        const b = req.body || {};
        const pasos = Math.max(0, Math.min(5, parseInt(b.pasos, 10) || 0));
        let msg;
        if(b.dinamica){
            msg = '🎄 DINÁMICA COMPLETA EN BONÜ.COM\n\n👤 ' + waSanitizar(b.nombre, 60) + '\n📧 ' + waSanitizar(b.email, 60) + '\n✅ 5 likes ❤️ + pasos de redes\n👉 Panel → Promoción: asigna su BonüGift $1,000';
        } else {
            msg = '🔔 NUEVO REGISTRO EN BONÜ.COM\n\n👤 ' + waSanitizar(b.nombre, 60) + '\n📧 ' + waSanitizar(b.email, 60) + '\n📱 ' + waSanitizar(b.telefono || '', 30) + (b.direccion ? '\n🏠 ' + waSanitizar(b.direccion, 140) : '') + '\n🏷️ ' + (b.tipo === 'vendedor' ? 'Vendedor' : 'Cliente') + '\n🎁 BonüGift: asignada automáticamente (Merry Christmas)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' });
        }
        const r = await waEnviarCallMeBot(msg);
        if(!r.ok) return res.status(502).json({ success: false, error: r.error || ('CallMeBot respondió ' + r.status) });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/status', (req, res) => res.json({
    success: true,
    version: 'v9.9.6-DESCRIPCIONES-LARGAS 2026-12-20',
    reportesDueno: true,
    firestore: !!firestore,
    email: emailConfigurado,
    whatsapp: waConfigurado,
    whatsappNums: WA_TARGETS.length,
    stripe: !!stripe,
    mercadoPago: !!MERCADO_PAGO_ACCESS_TOKEN,
    bonupay: !!(BONUPAY_ACCESS_TOKEN || MERCADO_PAGO_ACCESS_TOKEN),
    paypal: !!(PAYPAL_CLIENT_ID && PAYPAL_CLIENT_SECRET)
}));

app.get('/api/categorias', (req, res) => res.json({ 
    success: true, 
    categorias: CATEGORIAS 
}));

app.get('/api/config', (req, res) => res.json({
    success: true,
    stripePublicKey: process.env.STRIPE_PUBLIC_KEY || null,
    mercadoPagoPublicKey: process.env.MERCADO_PAGO_PUBLIC_KEY || null,
    paypalClientId: process.env.PAYPAL_CLIENT_ID || null,
    paypalMode: PAYPAL_MODE,
    /* SAGA 4: reglas públicas de cashback para que el frontend las muestre */
    cashbackReglas: {
        base: CASHBACK_BASE,
        niveles: [
            { pct: 10, totalMinimo: UMBRAL_CASHBACK_10, piezasMinimasPorProducto: QTY_MIN_CASHBACK_10 },
            { pct: 15, totalMinimo: UMBRAL_CASHBACK_15 }
        ],
        maxProducto: CASHBACK_MAX_PRODUCTO,
        listaPromos: LISTA_CASHBACK
    }
}));

app.post('/api/verify-stock', async (req, res) => {
    const { items } = req.body;
    
    if (!firestore || !items?.length) {
        return res.json({ success: true, available: true });
    }
    
    try {
        const results = [];
        
        for (const item of items) {
            const prodDoc = await firestore.collection('productos').doc(item.id).get();
            
            if (!prodDoc.exists) {
                results.push({ id: item.id, available: false, reason: 'No existe' });
                continue;
            }
            
            const prod = prodDoc.data();
            const cantidad = parseInt(item.cantidad) || 1;
            
            results.push({
                id: item.id,
                available: (prod.stock || 0) >= cantidad,
                stock: prod.stock || 0,
                precioFinal: prod.precioFinal
            });
        }
        
        const allAvailable = results.every(r => r.available);
        
        res.json({ 
            success: true, 
            available: allAvailable,
            items: results
        });
    } catch (error) {
        res.json({ success: true, available: true });
    }
});

/* ========== PRODUCTOS PÚBLICOS ========== */
/* ========== [CACHE-PRODUCTOS 2026-12-11] cuota de Firebase ==========
   El plan gratis de Firestore da 50,000 lecturas al día. Antes, CADA visita a
   la tienda leía hasta 3,000 documentos (el frontend pide /api/products?limit=3000)
   y la cuota se agotaba el mismo día: la tienda se quedaba sin productos hasta
   el reinicio de la cuota (~2 AM hora México).
   Ahora la lista de productos vive hasta 1 hora en la memoria del servidor: las
   visitas leen de memoria (0 lecturas de Firebase) y Firebase solo se consulta
   cada hora O en cuanto cambia un producto (alta, cambio, baja, stock: todo
   invalida la cache al momento, así la tienda siempre muestra los cambios).
   No guarda datos privados: la vista de admin sigue consultando en vivo. */
const CACHE_PRODUCTOS = { datos: new Map(), TTL: 60 * 60 * 1000, invalidadaEn: 0 };
function invalidarCacheProductos() {
    CACHE_PRODUCTOS.invalidadaEn = Date.now();
    CACHE_PRODUCTOS.datos.clear();
    console.log('[CACHE-PRODUCTOS] invalidada (cambio en productos)');
}

app.get('/api/products', async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const { limit = 50, categoria, tipo, search } = req.query;
        /* [OCULTAR-PROV 2026-12-10] sin sesión admin, la respuesta sale LIMPIA:
           nada de costos ni SKUs del proveedor; proveedor siempre 'Bonü' */
        const adminPide = await esAdminReq(req);
        /* [CACHE-PRODUCTOS 2026-12-11] solo se cachea la vista PÚBLICA (la que
           usa la tienda). Las sesiones admin van en vivo: el panel siempre ve
           los cambios al instante. */
        const clave = [parseInt(limit) || 50, categoria || '', tipo || '', adminPide ? 'admin' : 'publico'].join('|');
        const ahoraCache = Date.now();
        let productos = null;
        const entrada = adminPide ? null : (CACHE_PRODUCTOS.datos.get(clave) || null);
        if (entrada && entrada.ts > CACHE_PRODUCTOS.invalidadaEn && (ahoraCache - entrada.ts) < CACHE_PRODUCTOS.TTL) {
            productos = entrada.lista.slice();
        } else {
            let query = firestore.collection('productos');
            
            if (categoria) query = query.where('categoria', '==', categoria);
            if (tipo) query = query.where('tipo', '==', tipo);
            
            const snapshot = await query.limit(parseInt(limit)).get();
            productos = [];
            
            snapshot.forEach(doc => {
                const data = doc.data();
                /* [FASTSALES v9.9.3] los Miércoles Amarillos no se mezclan con el catálogo
                   general: salen SOLO por su sección el miércoles (o para el admin). */
                if (!adminPide && String((data && data.tipo) || '') === 'FastSales' && !(tipo === 'FastSales' && fastSalesEsMiercoles())) return;
                // Optimizar imágenes con Cloudinary
                const optimizedData = getOptimizedProductImages(data);
                /* [SHARE-IMG 2026-11-19] id REAL al final: algunos productos guardan un campo "id"
                   interno propio y antes lo tapaba el id verdadero del documento — con ese id falso
                   la vista previa al compartir no encontraba el producto y salía sin imagen. */
                const completo = Object.assign({}, optimizedData, { id: doc.id });
                productos.push(adminPide ? completo : limpiarProductoPublico(completo));
            });
            if (!adminPide) CACHE_PRODUCTOS.datos.set(clave, { ts: ahoraCache, lista: productos });
        }
        
        if (search?.trim()) {
            const s = search.toLowerCase();
            productos = productos.filter(p =>
                p.nombre?.toLowerCase().includes(s) ||
                p.categoria?.toLowerCase().includes(s) ||
                p.descripcion?.toLowerCase().includes(s)
            );
        }
        
        productos.sort((a, b) => String(b.fechaAgregado || '').localeCompare(String(a.fechaAgregado || '')));
        res.json({ success: true, productos });
    } catch (error) {
        console.error('Error en /api/products:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});
app.get('/api/products/:id', async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        /* [SHARE-IMG 2026-11-19] id real primero; si no existe, respaldo por el campo id interno */
        let productDoc = await firestore.collection('productos').doc(req.params.id).get();
        if (!productDoc.exists && /^\d+$/.test(String(req.params.id))) {
            const altN = await firestore.collection('productos').where('id', '==', Number(req.params.id)).limit(1).get().catch(() => null);
            if (altN && !altN.empty) productDoc = altN.docs[0];
        }
        if (!productDoc.exists) {
            const altS = await firestore.collection('productos').where('id', '==', String(req.params.id)).limit(1).get().catch(() => null);
            if (altS && !altS.empty) productDoc = altS.docs[0];
        }
        
        if (!productDoc.exists) {
            return res.status(404).json({ success: false, error: 'Producto no encontrado' });
        }
        
        const data = productDoc.data();
        const optimizedData = getOptimizedProductImages(data);
        const completo = Object.assign({}, optimizedData, { id: productDoc.id });
        
        res.json({ 
            success: true, 
            producto: (await esAdminReq(req)) ? completo : limpiarProductoPublico(completo)
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

/* ========== PROVEEDORES ========== */
let cjAccessToken = null, cjTokenExpiry = null, cjTokenPromise = null;
/* [CJ-AUTO 2026-12-06] La llave CJ puede vivir en Render (CJ_API_KEY) o en Firestore config/cj_config.
   Así Alberto NO toca variables de entorno: la llave se guarda por el panel/agente. */
let cjApiKeyCache = '', cjApiKeyCacheExpira = 0;

async function cjApiKeyDesdeConfig() {
    if (cjApiKeyCache && Date.now() < cjApiKeyCacheExpira) return cjApiKeyCache;
    if (!firestore) return '';
    try {
        const doc = await firestore.collection('config').doc('cj_config').get();
        const k = String((doc.data() || {}).apiKey || '').trim();
        if (k) { cjApiKeyCache = k; cjApiKeyCacheExpira = Date.now() + 10 * 60 * 1000; }
        return k;
    } catch (e) { return ''; }
}

/* [DOLAR-MIN20 2026-12-06] Conversión USD→MXN para las importaciones de CJ.
   REGLA DE BONÜ (la misma que manejan CJ y AliExpress según Alberto):
   · El dólar NUNCA baja de $20 MXN (evita faltantes al cobrar al cliente y pagar al proveedor).
   · Si el dólar real pasa de $20, se cierra al peso inmediato hacia arriba
     (ej. $21.50 → $22, $20.10 → $21, $22.00 → $22).
   Orden de fuentes: 1) valor manual tasaUsdMxn en config/cj_config (si existe y tasaAuto no
   está activo); 2) dólar real de internet (open.er-api.com, respaldo frankfurter.dev);
   3) piso final $20. El resultado SIEMPRE pasa por la regla. Cache 1 h (10 min si falló internet). */
let cjTasaCache = { valor: 0, fuente: '', expira: 0 };

function cjReglaDolar(t) {
    const v = parseFloat(t);
    if (!isFinite(v) || v <= 1) return 20;
    return Math.max(20, Math.ceil(Math.round(v * 100) / 100)); /* mínimo $20 + cierre al peso inmediato hacia arriba */
}

async function cjTasaViva() {
    try {
        const ctl = new AbortController();
        const t1 = setTimeout(() => ctl.abort(), 6000);
        const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: ctl.signal });
        clearTimeout(t1);
        const d = await r.json();
        const m = parseFloat((d.rates || {}).MXN);
        if (isFinite(m) && m > 5 && m < 60) return m;
    } catch (e) {}
    try {
        const ctl2 = new AbortController();
        const t2 = setTimeout(() => ctl2.abort(), 6000);
        const r2 = await fetch('https://api.frankfurter.dev/v1/latest?base=USD&symbols=MXN', { signal: ctl2.signal });
        clearTimeout(t2);
        const d2 = await r2.json();
        const m2 = parseFloat((d2.rates || {}).MXN);
        if (isFinite(m2) && m2 > 5 && m2 < 60) return m2;
    } catch (e) {}
    return 0;
}

async function cjTasaUsdMxn() {
    if (cjTasaCache.valor && Date.now() < cjTasaCache.expira) return cjTasaCache.valor;
    let bruto = 0, fuente = 'piso $20 (internet falló)';
    let manual = false;
    if (firestore) {
        try {
            const doc = await firestore.collection('config').doc('cj_config').get();
            const cfg = doc.data() || {};
            const t = parseFloat(cfg.tasaUsdMxn);
            if (cfg.tasaAuto !== true && isFinite(t) && t > 1 && t < 100) { bruto = t; fuente = 'manual (config)'; manual = true; }
        } catch (e) {}
    }
    if (!manual) {
        const viva = await cjTasaViva();
        if (viva) { bruto = viva; fuente = 'internet (dólar real de hoy)'; }
    }
    const final = cjReglaDolar(bruto);
    cjTasaCache = { valor: final, fuente, expira: Date.now() + (bruto ? 60 : 10) * 60 * 1000 };
    console.log(`💱 [DOLAR-MIN20] dólar aplicado: $${final} MXN (fuente: ${fuente}; real: ${bruto || 'n/d'})`);
    return final;
}

async function getCJToken() {
    const clave = (CJ_API_KEY || '').trim() || await cjApiKeyDesdeConfig();
    if (!clave) throw new Error('CJ_API_KEY no configurada');
    
    if (cjAccessToken && cjTokenExpiry && new Date() < new Date(cjTokenExpiry)) {
        return cjAccessToken;
    }
    
    if (cjTokenPromise) return cjTokenPromise;
    
    cjTokenPromise = (async () => {
        try {
            const response = await fetch(`${CJ_API_URL}/authentication/getAccessToken`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ apiKey: clave })
            });
            
            const data = await response.json();
            
            if (data.code === 200 && data.data?.accessToken) {
                cjAccessToken = data.data.accessToken;
                cjTokenExpiry = data.data.accessTokenExpiryDate;
                return cjAccessToken;
            }
            
            throw new Error(`Error CJ: ${data.message}`);
        } finally { 
            cjTokenPromise = null; 
        }
    })();
    
    return cjTokenPromise;
}

/* ========== [CJ-AUTO 2026-12-06] PEDIDO AUTOMÁTICO A CJ CUANDO ENTRA UNA VENTA ========== */
/* Cuando una orden se marca pagada, esta función crea el pedido en CJ Dropshipping
   con la dirección del cliente y lo paga desde el SALDO CJ (payType=2).
   Si no hay saldo, intenta crearlo sin pagar (payType=3) para que quede listo en el panel de CJ. */

async function cjNombreLogistica(token, vid) {
    const preferidos = ['CJPacket MX Ordinary', 'CJPacket MX Sensitive', 'CJPacket Ordinary', 'YunExpress Ordinary'];
    try {
        const r = await fetch(`${CJ_API_URL}/logistic/freightCalculate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'CJ-Access-Token': token },
            body: JSON.stringify({ startCountryCode: 'CN', endCountryCode: 'MX', products: [{ quantity: 1, vid }] })
        });
        const d = await r.json();
        const nombres = (((d.data || {}).list || []) || []).map(x => x.logisticName).filter(Boolean);
        return nombres.find(n => preferidos.includes(n)) || nombres[0] || 'CJPacket MX Ordinary';
    } catch (e) {
        return 'CJPacket MX Ordinary';
    }
}

async function cjAutoPedido(orderId) {
    if (!firestore) return;
    const ref = firestore.collection('pedidos').doc(orderId);
    const doc = await ref.get();
    if (!doc.exists) return;
    const orden = doc.data() || {};
    if (orden.cjEstado) return; /* ya gestionado */
    
    /* [OCULTAR-PROV 2026-12-10] el pedido ya NO depende del nombre del proveedor guardado
       en la orden: cada ítem se mira en la colección privada y si tiene variante
       conectada, se manda. Así funciona igual después de limpiar los docs públicos. */
    const items = (orden.items || []);
    if (!items.length) return; /* orden sin productos */
    
    console.log(`🤖 PEDIDO-AUTO: procesando pedido ${orderId} (${items.length} items)`);
    
    const lineas = [];
    const faltantes = [];
    for (const it of items) {
        try {
            /* [SEED-FLASH v9.6] los productos semilla Flash viven SOLO en el HTML
               (para que el slider se vea aunque Firestore esté sin cuota) y traen
               la variante CJ DENTRO del id: seedflash-<vid>. Así el pedido
               automático los manda a CJ igual que cualquier otro producto. */
            if (String(it.id || '').startsWith('seedflash-')) {
                const vidSeed = String(it.id).slice('seedflash-'.length);
                if (/^\d{6,}$/.test(vidSeed)) {
                    lineas.push({
                        vid: vidSeed,
                        quantity: Math.min(30, parseInt(it.cantidad, 10) || 1),
                        storeProductName: String(it.nombre || '').slice(0, 200)
                    });
                    continue;
                }
                faltantes.push(String(it.nombre || it.id).slice(0, 60));
                continue;
            }
            const priv = await leePriv(it.id);
            const vid = priv.cjVidDefault || '';
            if (vid) {
                lineas.push({
                    vid: vid,
                    quantity: Math.min(30, parseInt(it.cantidad, 10) || 1),
                    storeProductName: String(it.nombre || '').slice(0, 200)
                });
            } else {
                faltantes.push(String(it.nombre || it.id).slice(0, 60));
            }
        } catch (eP) {
            faltantes.push(String(it.nombre || it.id).slice(0, 60));
        }
    }
    
    if (!lineas.length) {
        await ref.set({
            cjEstado: 'mapeo-pendiente',
            cjFaltantes: faltantes,
            cjNota: 'Productos sin variante mapeada — pásalo manual o mapea en Conexión'
        }, { merge: true });
        waEnviarCallMeBot('⚠️ PEDIDO AUTOMÁTICO — SIN MAPEO\n\n🧾 ' + orderId + '\n❓ Productos sin variante conectada:\n' + faltantes.map(f => '• ' + f).join('\n') + '\n\n👉 Pasa el pedido manual o usa el panel: Órdenes → Conexión → Mapear variantes').catch(() => {});
        return;
    }
    
    let token;
    try { token = await getCJToken(); }
    catch (eT) {
        await ref.set({ cjEstado: 'error-cj', cjError: 'sin llave: ' + eT.message }, { merge: true });
        waEnviarCallMeBot('⚠️ PEDIDO AUTOMÁTICO — SIN LLAVE\n\n🧾 ' + orderId + '\nGuarda tu API Key en: Panel → Órdenes → Conexión').catch(() => {});
        return;
    }
    
    /* Dirección: preferir direccionDetalles (campos separados del checkout); fallback al texto */
    const det = orden.direccionDetalles || {};
    const dirTxt = typeof orden.direccion === 'string' ? orden.direccion : String((orden.direccion || {}).direccion || '');
    const calle = String(det.calle || dirTxt || 'Sin dirección').slice(0, 490);
    const ciudad = String(det.ciudad || '').slice(0, 90) || 'Ciudad de Mexico';
    const estado = String(det.estado || '').slice(0, 90) || 'Ciudad de Mexico';
    const cp = String(det.cp || '').slice(0, 18);
    const telefono = String(det.telefono || orden.phone || '').slice(0, 20);
    
    const logisticName = await cjNombreLogistica(token, lineas[0].vid);
    
    const cuerpo = {
        orderNumber: orderId,
        shippingCountryCode: 'MX',
        shippingCountry: 'Mexico',
        shippingProvince: estado,
        shippingCity: ciudad,
        shippingAddress: calle,
        shippingAddress2: String(det.colonia || '').slice(0, 490) || undefined,
        shippingZip: cp || undefined,
        shippingCustomerName: String(orden.usuario || 'Cliente').slice(0, 90),
        shippingPhone: telefono || undefined,
        fromCountryCode: 'CN',
        logisticName,
        payType: 2,
        isSandbox: 0,
        email: String(orden.emailCliente || '').slice(0, 90) || undefined,
        products: lineas
    };
    
    const crear = async (payType) => {
        const r = await fetch(`${CJ_API_URL}/shopping/order/createOrderV2`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'CJ-Access-Token': token },
            body: JSON.stringify({ ...cuerpo, payType })
        });
        return await r.json();
    };
    
    let resp = await crear(2);
    let modo = 'saldo CJ';
    if (resp.code !== 200) {
        console.warn('CJ-AUTO payType=2 fallo (' + resp.code + ' ' + resp.message + ') — intento payType=3');
        resp = await crear(3);
        modo = 'orden creada sin pagar (faltó saldo)';
    }
    
    if (resp.code !== 200) {
        await ref.set({ cjEstado: 'error-cj', cjError: String(resp.message || 'error CJ').slice(0, 200) }, { merge: true });
        waEnviarCallMeBot('❌ CJ AUTOMÁTICO — ERROR\n\n🧾 ' + orderId + '\nCJ respondió: ' + String(resp.message || 'desconocido').slice(0, 120) + '\n\n👉 Pasa este pedido manual en CJ').catch(() => {});
        return;
    }
    
    const dd = resp.data || {};
    const cjOrderId = dd.orderId || (Array.isArray(dd.cjOrderNumbers) && dd.cjOrderNumbers[0]) || '';
    const costoTotalUsd = parseFloat(dd.actualPayment) || parseFloat(dd.orderOriginalAmount) || null;
    const costoProdUsd = parseFloat(dd.productAmount) || null;
    const costoEnvioUsd = parseFloat(dd.postageAmount) || null;
    const porPagar = !costoTotalUsd; /* payType=3 no cobra */
    
    await ref.set({
        cjEstado: porPagar ? 'creado-por-pagar' : 'enviado',
        cjOrderId: String(cjOrderId).slice(0, 60),
        cjShipmentOrderId: String(dd.shipmentOrderId || '').slice(0, 60),
        cjLogistica: logisticName,
        cjCostoTotalUsd: costoTotalUsd,
        cjCostoProductoUsd: costoProdUsd,
        cjCostoEnvioUsd: costoEnvioUsd,
        cjModo: modo,
        cjAutoFecha: new Date().toISOString()
    }, { merge: true });
    
    console.log(`🤖 CJ-AUTO: ${orderId} -> CJ ${cjOrderId} (${modo}) costo $${costoTotalUsd || '?'} USD`);
    
    waEnviarCallMeBot(porPagar
        ? '🤖 CJ AUTOMÁTICO — PEDIDO CREADO (POR PAGAR)\n\n🧾 ' + orderId + '\n🌐 Folio CJ: ' + cjOrderId + '\n🚚 Envío: ' + logisticName + '\n⚠️ No hubo saldo CJ para pagarlo: entra a CJ → Orders y paga ese pedido.\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })
        : '🤖 CJ AUTOMÁTICO — PEDIDO ENVIADO A CJ ✅\n\n🧾 ' + orderId + '\n🌐 Folio CJ: ' + cjOrderId + '\n🚚 Envío: ' + logisticName + '\n💵 Costo CJ: $' + (costoTotalUsd || '?') + ' USD (producto $' + (costoProdUsd || '?') + ' + envío $' + (costoEnvioUsd || '?') + ')\n💳 Pagado de tu saldo CJ\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })
    ).catch(() => {});
}

async function cjEstadoConexion() {
    let tokenOk = false, saldo = null, error = null;
    try {
        const t = await getCJToken();
        tokenOk = !!t;
        if (tokenOk) {
            const r = await fetch(`${CJ_API_URL}/shopping/pay/getBalance`, { headers: { 'CJ-Access-Token': t } });
            const d = await r.json();
            if (d.code === 200) saldo = d.data;
            else error = d.message || 'saldo no disponible';
        }
    } catch (e) { error = e.message; }
    return { tokenOk, saldo, error };
}

app.get('/api/cj/product/:sku', verificarAdmin, async (req, res) => {
    const { sku } = req.params;
    
    if (!CJ_API_KEY && !firestore) {
        return res.status(500).json({ success: false, error: 'Llave de CJ no configurada' });
    }
    
    try {
        const token = await getCJToken();
        const searchRes = await fetch(`${CJ_API_URL}/product/list?productSku=${encodeURIComponent(sku)}&pageNum=1&pageSize=1`, {
            headers: { 'CJ-Access-Token': token }
        });
        
        const searchData = await searchRes.json();
        
        if (searchData.code !== 200 || !searchData.data?.list?.length) {
            return res.status(404).json({ 
                success: false, 
                error: `Producto ${sku} no encontrado en CJ` 
            });
        }
        
        const product = searchData.data.list[0];
        
        /* [CJ-TASA 2026-12-06][DOLAR-MIN20 2026-12-06] los precios de CJ vienen en USD; se convierten
           a MXN para el formulario con la regla de Alberto: dólar mínimo $20 y cierre al peso
           inmediato hacia arriba (la conversión sirve para el precio base Y para todas las variantes) */
        const tasa = await cjTasaUsdMxn();
        const aMxn = usd => Math.round((parseFloat(usd) || 0) * tasa * 100) / 100;
        
        /* [CJ-VARIANTES 2026-12-06] variantes reales del producto (color/talla/etc.) con su precio
           ya convertido a MXN, en el MISMO formato que AliExpress para que el formulario las
           autollene igual (chips + versiones con precio propio). */
        let variantes = [];
        let variantesCrudas = [];
        try {
            if (product.pid) {
                const qRes = await fetch(`${CJ_API_URL}/product/query?pid=${encodeURIComponent(product.pid)}`, { headers: { 'CJ-Access-Token': token } });
                const qData = await qRes.json();
                const vs = ((qData.data || {}).variants || []);
                const nombresProps = String((qData.data || {}).variantKeys || '').split(',').map(s => s.trim()).filter(Boolean);
                variantesCrudas = vs
                    .filter(v => v && parseFloat(v.variantSellPrice) > 0 && v.variantKey && v.variantKey !== 'A');
                variantes = variantesCrudas
                    .slice(0, 60)
                    .map(v => {
                        const partes = String(v.variantKey || '').split('/').map(s => s.trim()).filter(Boolean);
                        let atributos = partes.map((val, i) => `${nombresProps[i] || 'Opción ' + (i + 1)}: ${val}`);
                        if (!atributos.length) atributos = ['Versión: ' + (v.variantSku || v.vid || '')];
                        return {
                            atributos,
                            precio: aMxn(v.variantSellPrice),
                            moneda: 'MXN',
                            vid: String(v.vid || ''),
                            sku: String(v.variantSku || ''),
                            imagen: String(v.variantImage || v.image || '').trim()
                        };
                    });
            }
        } catch (eV) { console.warn('CJ preview variantes:', eV.message); }
        
        /* [VARIANTE-EXACTA 2026-12-08] Cuando Alberto pega el SKU de UNA VARIANTE (ej.
           CJJT154020726ZA), CJ regresa el producto PADRE SIN precio base (sellingPrice=null)
           y el formulario acababa tomando la variante MÁS BARATA ($6.88) en vez de SU variante
           ($7.28) — por eso el costo no cuadraba con CJ. Ahora: si el SKU pedido es una de las
           variantes, el precio de ESA variante ES el costo base. */
        const skuPedido = String(sku || '').trim().toUpperCase();
        const vPedida = variantesCrudas.find(v => String(v.variantSku || '').trim().toUpperCase() === skuPedido) || null;
        let precioUsdBase = parseFloat(product.sellingPrice);
        let baseFuente = 'CJ producto';
        if (vPedida && parseFloat(vPedida.variantSellPrice) > 0) {
            precioUsdBase = parseFloat(vPedida.variantSellPrice);
            baseFuente = 'CJ variante pedida';
        }
        const precioMxn = aMxn(precioUsdBase);
        let costoMxn = aMxn(product.costPrice);
        if (!(costoMxn > 0) && precioMxn > 0) costoMxn = precioMxn;
        
        /* [ENVIO-REAL-CJ 2026-12-08] CJ NO incluye el envío en el precio de la variante: el flete
           se cobra APARTE (ej. CJJT154020726ZA: $7.28 producto + $18.44 envío a México). Antes
           bonü ponía solo el producto y por eso los precios no cuadraban con lo que Alberto ve
           en CJ. Calculo el flete REAL CN→MX de 1 pieza de la variante base (el método más
           barato) y lo entrego para que el formulario lo sume al costo. Si falla, no tumba la
           importación: envioMxn queda en 0 y el formulario avisa. */
        let envioUsd = 0, envioMxn = 0, metodoEnvio = '';
        try {
            const vidEnvio = (vPedida && vPedida.vid) || (variantesCrudas[0] && variantesCrudas[0].vid) || '';
            if (vidEnvio) {
                const fRes = await fetch(`${CJ_API_URL}/logistic/freightCalculate`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'CJ-Access-Token': token },
                    body: JSON.stringify({ startCountryCode: 'CN', endCountryCode: 'MX', products: [{ quantity: 1, vid: vidEnvio }] })
                });
                const fData = await fRes.json();
                const listaF = Array.isArray(fData.data) ? fData.data : (((fData.data || {}).list) || []);
                const okF = listaF.filter(x => x && parseFloat(x.logisticPrice) > 0)
                    .sort((a, b) => parseFloat(a.logisticPrice) - parseFloat(b.logisticPrice));
                if (okF.length) {
                    envioUsd = Math.round(parseFloat(okF[0].logisticPrice) * 100) / 100;
                    envioMxn = aMxn(envioUsd);
                    metodoEnvio = String(okF[0].logisticName || '');
                }
            }
        } catch (eF) { console.warn('CJ preview envio:', eF.message); }
        
        const variantePedida = vPedida ? { vid: String(vPedida.vid || ''), sku: String(vPedida.variantSku || ''), key: String(vPedida.variantKey || '') } : null;
        
        /* [SAGA4-CJ 2026-12-06] precio de venta sugerido con el margen/cashback configurados (igual que AliExpress) */
        let preciosSugeridos = null;
        try {
            await cargarConfigPrecios();
            const sugerido = calcularPrecioVenta({ costo: precioMxn, margen: configPrecios.margenDefault, cashback: configPrecios.cashbackDefault });
            preciosSugeridos = {
                margenUsado: configPrecios.margenDefault,
                cashbackUsado: configPrecios.cashbackDefault,
                descMayoreo6: configPrecios.descMayoreo6,
                precioUnitario: sugerido.precioFinal,
                precio6: sugerido.precio6,
                gananciaRealPorPieza: sugerido.gananciaRealPorPieza,
                tablaMargenes: tablaPreciosPorMargen({ costo: precioMxn, cashback: configPrecios.cashbackDefault })
            };
        } catch (eS) { console.warn('CJ preview preciosSugeridos:', eS.message); }
        
        res.json({ 
            success: true, 
            product: {
                name: product.productNameEn || product.productName || `Producto ${sku}`,
                description: product.productDescription || '',
                price: precioMxn,
                cost: costoMxn,
                images: product.productImage ? [product.productImage] : [],
                sku: product.productSku || sku,
                pid: product.pid || '',
                variantes,
                envioMxn,
                envioUsd,
                metodoEnvio,
                variantePedida,
                baseFuente
            },
            preciosSugeridos,
            tasaUsdMxn: tasa,
            tasaFuente: cjTasaCache.fuente || ''
        });
    } catch (error) {
        console.error('Error CJ product:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/cj/import', verificarAdmin, async (req, res) => {
    let { sku, precioVenta, tipo, categoria } = req.body;
    
    if (!sku || !precioVenta) {
        return res.status(400).json({ success: false, error: 'SKU y precioVenta requeridos' });
    }
    
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const token = await getCJToken();
        const listRes = await fetch(`${CJ_API_URL}/product/list?productSku=${encodeURIComponent(sku)}&pageNum=1&pageSize=1`, {
            headers: { 'CJ-Access-Token': token }
        });
        
        const listData = await listRes.json();
        
        if (listData.code !== 200 || !listData.data?.list?.length) {
            throw new Error(`Producto ${sku} no encontrado`);
        }
        
        const producto = listData.data.list[0];
        const nombre = producto.productNameEn || producto.productName || `Producto ${sku}`;
        
        /* [CJ-AUTO 2026-12-06] Guardar también pid + variantes de una vez, para el pedido automático */
        let cjVidDefault = '', cjVariantes = [];
        try {
            const pidCJ = producto.pid;
            if (pidCJ) {
                const qRes = await fetch(`${CJ_API_URL}/product/query?pid=${encodeURIComponent(pidCJ)}`, { headers: { 'CJ-Access-Token': token } });
                const qData = await qRes.json();
                const vs = ((qData.data || {}).variants || []);
                cjVariantes = vs.slice(0, 40).filter(v => v.vid).map(v => ({ vid: v.vid, sku: v.variantSku || '', key: v.variantKey || '', precio: parseFloat(v.variantSellPrice) || 0 }));
                const ele = cjVariantes.find(c => c.sku === sku) || cjVariantes[0];
                cjVidDefault = ele ? ele.vid : '';
            }
        } catch (eV) { console.warn('CJ import variantes:', eV.message); }
        
        /* [LIMPIEZA 2026-12-11] ANTI-REPETIDOS: si el SKU ya está publicado, NO se vuelve a publicar */
        if (await skuYaExiste(sku)) {
            return res.status(409).json({ success: false, error: `El producto ${sku} ya está publicado en tu tienda (no duplico nada). Edítalo desde el panel si necesitas cambiar algo.` });
        }
        
        const productoFinal = {
            sku,
            nombre,
            descripcion: producto.productDescription || '',
            categoria: normalizarCategoriaOficial(categoria, nombre, producto.productDescription || ''),
            precioFinal: parseFloat(precioVenta),
            precioOriginal: parseFloat(precioVenta) * 1.15,
            descuento: 13,
            stock: producto.inventory || 100,
            tipo: tipo || 'Ofertas',
            rating: 0,
            /* [LIMPIEZA 2026-12-11] sin imagen del proveedor NO se inventa una foto genérica
               (jamás picsum/placehold): el producto va sin fotos y el guardián de la tienda
               no lo muestra hasta que Alberto le ponga una imagen real. */
            imagenes: producto.productImage ? [producto.productImage] : [],
            proveedor: 'Bonü',
            refHash: hashRefPid(producto.pid || sku),
            costoEnvio: 0,
            envioGratis: true,
            tasaIVA: 16,
            fechaAgregado: new Date().toISOString()
        };
        
        /* [OCULTAR-PROV 2026-12-10] los datos del proveedor (pid, variantes) van a la
           colección privada; el doc público queda sin rastro */
        const docRef = await firestore.collection('productos').add(productoFinal);
        await firestore.collection('productos_priv').doc(docRef.id).set({
            cjPid: producto.pid || '',
            cjVidDefault,
            cjVariantes,
            cjMapeo: cjVidDefault ? 'auto' : 'sin-sku',
            cjSku: sku,
            skuPub: sku,
            nombrePriv: String(nombre).slice(0, 90),
            fechaPriv: new Date().toISOString()
        }, { merge: true });
        
        console.log(`✅ Producto guardado (importación): ${docRef.id}`);
        invalidarCacheProductos();
        
        res.json({ 
            success: true, 
            message: 'Producto importado', 
            id: docRef.id, 
            product: productoFinal 
        });
    } catch (error) {
        console.error('❌ Error CJ:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/tvcmall/product/:sku', verificarAdmin, async (req, res) => {
    const { sku } = req.params;
    
    if (!TVCMALL_API_KEY || !TVCMALL_API_SECRET) {
        return res.status(500).json({ success: false, error: 'TVCmall no configurado' });
    }
    
    try {
        const timestamp = Date.now();
        const sign = crypto.createHash('md5')
            .update(`${TVCMALL_API_KEY}${timestamp}${TVCMALL_API_SECRET}`)
            .digest('hex');
        
        const response = await fetch(`${TVCMALL_API_URL}/product/detail`, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json', 
                'X-API-Key': TVCMALL_API_KEY, 
                'X-Timestamp': timestamp, 
                'X-Sign': sign 
            },
            body: JSON.stringify({ sku })
        });
        
        const data = await response.json();
        
        if (!data?.success || !data.product) {
            return res.status(404).json({ 
                success: false, 
                error: `Producto ${sku} no encontrado en TVCmall` 
            });
        }
        
        const product = data.product;
        
        res.json({ 
            success: true, 
            product: {
                name: product.name || `Producto ${sku}`,
                description: product.description || '',
                price: parseFloat(product.price) || 0,
                cost: parseFloat(product.costPrice) || 0,
                images: product.images || (product.image ? [product.image] : []),
                sku: product.sku || sku
            }
        });
    } catch (error) {
        console.error('Error TVCmall product:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/tvcmall/import', verificarAdmin, async (req, res) => {
    const { sku, precioVenta, tipo, categoria } = req.body;
    
    if (!sku || !precioVenta) {
        return res.status(400).json({ success: false, error: 'SKU y precioVenta requeridos' });
    }
    
    if (!TVCMALL_API_KEY || !TVCMALL_API_SECRET) {
        return res.status(500).json({ success: false, error: 'TVCmall no configurado' });
    }
    
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const timestamp = Date.now();
        const sign = crypto.createHash('md5')
            .update(`${TVCMALL_API_KEY}${timestamp}${TVCMALL_API_SECRET}`)
            .digest('hex');
        
        const response = await fetch(`${TVCMALL_API_URL}/product/detail`, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json', 
                'X-API-Key': TVCMALL_API_KEY, 
                'X-Timestamp': timestamp, 
                'X-Sign': sign 
            },
            body: JSON.stringify({ sku })
        });
        
        const data = await response.json();
        
        if (!data?.success || !data.product) {
            throw new Error(`Producto ${sku} no encontrado en TVCmall`);
        }
        
        const product = data.product;
        const nombre = product.name || `Producto ${sku}`;
        
        /* [LIMPIEZA 2026-12-11] ANTI-REPETIDOS: si el SKU ya está publicado, NO se vuelve a publicar */
        if (await skuYaExiste(sku)) {
            return res.status(409).json({ success: false, error: `El producto ${sku} ya está publicado en tu tienda (no duplico nada). Edítalo desde el panel si necesitas cambiar algo.` });
        }
        
        const productoFinal = {
            sku,
            nombre,
            descripcion: product.description || '',
            categoria: normalizarCategoriaOficial(categoria, nombre, product.description || ''),
            precioFinal: parseFloat(precioVenta),
            precioOriginal: parseFloat(precioVenta) * 1.15,
            descuento: 13,
            stock: product.stock || 0,
            tipo: tipo || 'Ofertas',
            rating: 0,
            /* [LIMPIEZA 2026-12-11] sin imagen del proveedor NO se inventa foto genérica (jamás picsum) */
            imagenes: (Array.isArray(product.images) && product.images.length) ? product.images : (product.image ? [product.image] : []),
            proveedor: 'TVCmall',
            fechaAgregado: new Date().toISOString()
        };
        
        const docRef = await firestore.collection('productos').add(productoFinal);
        invalidarCacheProductos();
        
        res.json({ 
            success: true, 
            message: 'Producto TVCmall importado', 
            id: docRef.id, 
            product: productoFinal 
        });
    } catch (error) {
        console.error('❌ Error TVCmall import:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/sunsky/product/:sku', verificarAdmin, async (req, res) => {
    const { sku } = req.params;
    
    if (!SUNSKY_API_KEY || !SUNSKY_API_SECRET) {
        return res.status(500).json({ success: false, error: 'SunSky no configurado' });
    }
    
    try {
        const response = await fetch(`${SUNSKY_API_URL}/v1/product/details`, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json', 
                'X-API-Key': SUNSKY_API_KEY, 
                'X-API-Secret': SUNSKY_API_SECRET 
            },
            body: JSON.stringify({ sku })
        });
        
        const data = await response.json();
        
        if (!data?.success || !data.product) {
            return res.status(404).json({ 
                success: false, 
                error: `Producto ${sku} no encontrado en SunSky` 
            });
        }
        
        const product = data.product;
        
        res.json({ 
            success: true, 
            product: {
                name: product.name || `Producto ${sku}`,
                description: product.description || '',
                price: parseFloat(product.price) || 0,
                cost: parseFloat(product.costPrice) || 0,
                images: product.images || (product.image ? [product.image] : []),
                sku: product.sku || sku
            }
        });
    } catch (error) {
        console.error('Error SunSky product:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/sunsky/import', verificarAdmin, async (req, res) => {
    const { sku, precioVenta, tipo, categoria } = req.body;
    
    if (!sku || !precioVenta) {
        return res.status(400).json({ success: false, error: 'SKU y precioVenta requeridos' });
    }
    
    if (!SUNSKY_API_KEY || !SUNSKY_API_SECRET) {
        return res.status(500).json({ success: false, error: 'SunSky no configurado' });
    }
    
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const response = await fetch(`${SUNSKY_API_URL}/v1/product/details`, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json', 
                'X-API-Key': SUNSKY_API_KEY, 
                'X-API-Secret': SUNSKY_API_SECRET 
            },
            body: JSON.stringify({ sku })
        });
        
        const data = await response.json();
        
        if (!data?.success || !data.product) {
            throw new Error(`Producto ${sku} no encontrado en SunSky`);
        }
        
        const product = data.product;
        const nombre = product.name || `Producto ${sku}`;
        
        /* [LIMPIEZA 2026-12-11] ANTI-REPETIDOS: si el SKU ya está publicado, NO se vuelve a publicar */
        if (await skuYaExiste(sku)) {
            return res.status(409).json({ success: false, error: `El producto ${sku} ya está publicado en tu tienda (no duplico nada). Edítalo desde el panel si necesitas cambiar algo.` });
        }
        
        const productoFinal = {
            sku,
            nombre,
            descripcion: product.description || '',
            categoria: normalizarCategoriaOficial(categoria, nombre, product.description || ''),
            precioFinal: parseFloat(precioVenta),
            precioOriginal: parseFloat(precioVenta) * 1.15,
            descuento: 13,
            stock: product.stock || 0,
            tipo: tipo || 'Ofertas',
            rating: 0,
            /* [LIMPIEZA 2026-12-11] sin imagen del proveedor NO se inventa foto genérica (jamás picsum) */
            imagenes: (Array.isArray(product.images) && product.images.length) ? product.images : (product.image ? [product.image] : []),
            proveedor: 'SunSky',
            fechaAgregado: new Date().toISOString()
        };
        
        const docRef = await firestore.collection('productos').add(productoFinal);
        invalidarCacheProductos();
        
        res.json({ 
            success: true, 
            message: 'Producto SunSky importado', 
            id: docRef.id, 
            product: productoFinal 
        });
    } catch (error) {
        console.error('❌ Error SunSky import:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

/* ========== TRACKING ========== */
/* 📈 Monitor de tráfico (avisa por WhatsApp cuando sube de golpe) — v4 */
const traficoEstado = { horaActual: '', conteo: 0, avisadoEn: '', previos: [] };
function traficoRegistrarVisita(){
    const hora = new Date().toISOString().substring(0, 13);
    if(traficoEstado.horaActual !== hora){
        traficoEstado.previos.push(traficoEstado.conteo);
        if(traficoEstado.previos.length > 6) traficoEstado.previos.shift();
        traficoEstado.horaActual = hora;
        traficoEstado.conteo = 0;
        traficoEstado.avisadoEn = '';
    }
    traficoEstado.conteo++;
    try {
        const previos = traficoEstado.previos.filter(c => c > 0);
        const promedio = previos.length ? previos.reduce((a, b) => a + b, 0) / previos.length : 0;
        if(waConfigurado && traficoEstado.conteo >= 30 && traficoEstado.conteo >= promedio * 2 && traficoEstado.avisadoEn !== traficoEstado.horaActual){
            traficoEstado.avisadoEn = traficoEstado.horaActual;
            waEnviarCallMeBot('📈 AUMENTO DE TRÁFICO EN BONÜ.COM\n\n👀 ' + traficoEstado.conteo + ' visitas en la última hora' + (promedio ? ' (promedio horas previas: ' + Math.round(promedio) + '/h)' : '') + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })).catch(() => {});
        }
    } catch (e) { /* nunca romper el tracking */ }
}
app.post('/api/tracking/visita', async (req, res) => {
    const { pagina = '/', origen = 'directo', dispositivo = 'desktop', deviceId = '', excluido = false } = req.body;
    traficoRegistrarVisita();
    if (!firestore) return res.json({ success: true });
    
    /* [VISITAS-OWNER 2026-11-20] detectar sesión ADMIN por el token: esas visitas son del
       dueño y NO se cuentan. También se excluye si el dispositivo mandó excluido=true
       (botón «🚫 Excluir ESTE dispositivo» del panel). */
    let esAdminSesion = false;
    try {
        const authHeader = req.headers.authorization;
        if (authHeader?.startsWith('Bearer ')) {
            const decoded = await admin.auth().verifyIdToken(authHeader.split('Bearer ')[1]);
            esAdminSesion = decoded.admin === true;
            if (!esAdminSesion) {
                const adminDoc = await firestore.collection('admins').doc(decoded.uid).get();
                esAdminSesion = adminDoc.exists;
            }
        }
    } catch { esAdminSesion = false; }
    const noCuenta = esAdminSesion || excluido === true || excluido === 'true' || excluido === 1;
    
    try {
        const dvLimpio = String(deviceId || '').replace(/[^a-zA-Z0-9\-_]/g, '').slice(0, 48);
        await firestore.collection('trafico').add({ 
            pagina: String(pagina || '/').slice(0, 200), 
            origen: String(origen || 'directo').slice(0, 40), 
            dispositivo: String(dispositivo || 'desktop').slice(0, 20), 
            deviceId: dvLimpio,
            esAdmin: noCuenta,
            fecha: new Date().toISOString(), 
            ip: req.ip 
        });
    } catch { 
        /* nunca romper el tracking */ 
    }
    
    /* [VISITAS-OWNER 2026-11-20] solo las visitas de las DEMÁS personas suman el contador */
    if (!noCuenta) {
        try {
            await firestore.collection('config').doc('visitas').set({
                count: admin.firestore.FieldValue.increment(1),
                lastVisit: new Date().toISOString()
            }, { merge: true });
        } catch { /* si falla el contador, la visita igual quedó en trafico */ }
    }
    res.json({ success: true, contada: !noCuenta });
});

/* ========== ADMIN ENDPOINTS MEJORADOS ========== */

// Dashboard completo
app.get('/api/admin/dashboard-full', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const [pedidosSnap, productosSnap, usuariosSnap, transaccionesSnap] = await Promise.all([
            firestore.collection('pedidos').get(),
            firestore.collection('productos').get(),
            firestore.collection('clientes').get(),
            firestore.collection('transacciones').get()
        ]);
        
        const ordenes = [];
        pedidosSnap.forEach(doc => ordenes.push({ id: doc.id, ...doc.data() }));
        
        const hoy = new Date().toISOString().split('T')[0];
        let totalVentas = 0;
        let totalOrdenes = ordenes.length;
        let estados = { pendiente: 0, pagado: 0, enviado: 0, entregado: 0, cancelado: 0 };
        
        const ventasPorDia = Array(7).fill(0);
        const diasSemana = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
        const hoyDate = new Date();
        
        const productSales = {};
        
        ordenes.forEach(o => {
            totalVentas += o.total || 0;
            if (estados[o.estado] !== undefined) estados[o.estado]++;
            
            if (o.fecha) {
                const fecha = new Date(o.fecha);
                const diff = Math.floor((hoyDate - fecha) / (1000 * 60 * 60 * 24));
                if (diff >= 0 && diff < 7) {
                    ventasPorDia[6 - diff] += o.total || 0;
                }
            }
            
            if (o.items) {
                o.items.forEach(item => {
                    const key = item.id || item.nombre;
                    if (!productSales[key]) {
                        productSales[key] = { nombre: item.nombre, cantidad: 0, total: 0 };
                    }
                    productSales[key].cantidad += item.cantidad || 1;
                    productSales[key].total += (item.precio || 0) * (item.cantidad || 1);
                });
            }
        });
        
        const topProducts = Object.values(productSales)
            .sort((a, b) => b.cantidad - a.cantidad)
            .slice(0, 5);
        
        const lowStockProducts = [];
        productosSnap.forEach(doc => {
            const p = doc.data();
            if ((p.stock || 0) < 5) {
                lowStockProducts.push({ id: doc.id, nombre: p.nombre, stock: p.stock || 0 });
            }
        });
        
        const paymentMethods = {};
        ordenes.forEach(o => {
            const llavePago = o.pasarela || 'Desconocido';
            paymentMethods[llavePago] = (paymentMethods[llavePago] || 0) + 1;
        });
        
        const recentOrders = ordenes
            .sort((a, b) => new Date(b.fecha) - new Date(a.fecha))
            .slice(0, 5);
        
        let visits = 0;
        try {
            const visitasDoc = await firestore.collection('config').doc('visitas').get();
            if (visitasDoc.exists) visits = visitasDoc.data().count || 0;
        } catch (e) {}
        
        res.json({
            success: true,
            data: {
                totalVentas,
                totalOrdenes,
                totalUsuarios: usuariosSnap.size,
                totalProductos: productosSnap.size,
                visits,
                topProducts,
                lowStock: lowStockProducts,
                salesChart: {
                    labels: diasSemana,
                    data: ventasPorDia
                },
                paymentMethods: {
                    labels: Object.keys(paymentMethods),
                    data: Object.values(paymentMethods)
                },
                recentOrders: recentOrders.map(o => ({
                    id: o.id,
                    usuario: o.usuario || 'Cliente',
                    total: o.total || 0,
                    estado: o.estado || 'pagado',
                    fecha: o.fecha
                })),
                estados
            }
        });
    } catch (error) {
        console.error('Error en dashboard-full:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Órdenes con paginación
app.get('/api/admin/ordenes-full', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { estado, search, page = 1, limit = 10 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    try {
        let query = firestore.collection('pedidos');
        
        if (estado) {
            query = query.where('estado', '==', estado);
        }
        
        const snapshot = await query.orderBy('fecha', 'desc').get();
        let ordenes = [];
        snapshot.forEach(doc => ordenes.push({ id: doc.id, ...doc.data() }));
        
        if (search) {
            const s = search.toLowerCase();
            ordenes = ordenes.filter(o => 
                (o.id || '').toLowerCase().includes(s) ||
                (o.usuario || '').toLowerCase().includes(s) ||
                (o.emailCliente || '').toLowerCase().includes(s)
            );
        }
        
        const total = ordenes.length;
        const paginados = ordenes.slice(skip, skip + parseInt(limit));
        
        res.json({
            success: true,
            data: paginados,
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total,
                pages: Math.ceil(total / parseInt(limit))
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Detalle de orden
app.get('/api/admin/ordenes/:id', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const doc = await firestore.collection('pedidos').doc(req.params.id).get();
        
        if (!doc.exists) {
            return res.status(404).json({ success: false, error: 'Orden no encontrada' });
        }
        
        res.json({ success: true, orden: { id: doc.id, ...doc.data() } });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Usuarios con filtros
app.get('/api/admin/usuarios-full', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { tipo, search, gastoMin, gastoMax, page = 1, limit = 20 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    try {
        let query = firestore.collection('clientes');
        let usuarios = [];
        const snapshot = await query.get();
        snapshot.forEach(doc => usuarios.push({ id: doc.id, ...doc.data() }));
        
        if (tipo) {
            usuarios = usuarios.filter(u => u.tipo === tipo);
        }
        
        if (search) {
            const s = search.toLowerCase();
            usuarios = usuarios.filter(u => 
                (u.nombre || '').toLowerCase().includes(s) ||
                (u.email || '').toLowerCase().includes(s)
            );
        }
        
        const pedidosSnap = await firestore.collection('pedidos').get();
        const gastosPorUsuario = {};
        pedidosSnap.forEach(doc => {
            const o = doc.data();
            if (o.emailCliente) {
                gastosPorUsuario[o.emailCliente] = (gastosPorUsuario[o.emailCliente] || 0) + (o.total || 0);
            }
        });
        
        if (gastoMin || gastoMax) {
            usuarios = usuarios.filter(u => {
                const gasto = gastosPorUsuario[u.email] || 0;
                if (gastoMin && gasto < parseFloat(gastoMin)) return false;
                if (gastoMax && gasto > parseFloat(gastoMax)) return false;
                return true;
            });
        }
        
        const total = usuarios.length;
        const paginados = usuarios.slice(skip, skip + parseInt(limit));
        
        const result = paginados.map(u => ({
            ...u,
            totalSpent: gastosPorUsuario[u.email] || 0
        }));
        
        res.json({
            success: true,
            data: result,
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total,
                pages: Math.ceil(total / parseInt(limit))
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Vendedores con comisiones
app.get('/api/admin/vendedores-full', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const snapshot = await firestore.collection('vendedores').get();
        const vendedores = [];
        snapshot.forEach(doc => vendedores.push({ id: doc.id, ...doc.data() }));
        
        const pedidosSnap = await firestore.collection('pedidos').get();
        const comisionesPorVendedor = {};
        
        pedidosSnap.forEach(doc => {
            const o = doc.data();
            if (o.items) {
                o.items.forEach(item => {
                    const prov = item.proveedor || 'Bonü';
                    if (!comisionesPorVendedor[prov]) {
                        comisionesPorVendedor[prov] = { totalVentas: 0, comisionTotal: 0, comisionPagada: 0 };
                    }
                    const precio = (item.precio || 0) * (item.cantidad || 1);
                    comisionesPorVendedor[prov].totalVentas += precio;
                    comisionesPorVendedor[prov].comisionTotal += precio * 0.05;
                });
            }
        });
        
        const result = vendedores.map(v => ({
            ...v,
            totalVentas: comisionesPorVendedor[v.nombre]?.totalVentas || 0,
            comisionTotal: comisionesPorVendedor[v.nombre]?.comisionTotal || 0,
            comisionPagada: comisionesPorVendedor[v.nombre]?.comisionPagada || 0
        }));
        
        res.json({ success: true, data: result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Finanzas - Balance
app.get('/api/admin/finanzas/balance', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { startDate, endDate } = req.query;
    
    try {
        let query = firestore.collection('pedidos');
        const snapshot = await query.get();
        let ordenes = [];
        snapshot.forEach(doc => ordenes.push({ id: doc.id, ...doc.data() }));
        
        if (startDate) {
            const inicio = new Date(startDate);
            ordenes = ordenes.filter(o => new Date(o.fecha) >= inicio);
        }
        if (endDate) {
            const fin = new Date(endDate);
            fin.setHours(23, 59, 59, 999);
            ordenes = ordenes.filter(o => new Date(o.fecha) <= fin);
        }
        
        let ingresos = 0;
        let comisiones = 0;
        let ivaCobrado = 0;
        const ventasPorMes = {};
        
        ordenes.forEach(o => {
            ingresos += o.total || 0;
            comisiones += (o.total || 0) * 0.05;
            ivaCobrado += (o.total || 0) * 0.16;
            
            const fecha = new Date(o.fecha);
            const llaveMes = `${fecha.getFullYear()}-${String(fecha.getMonth()+1).padStart(2,'0')}`;
            if (!ventasPorMes[llaveMes]) ventasPorMes[llaveMes] = 0;
            ventasPorMes[llaveMes] += o.total || 0;
        });
        
        const gananciaNeta = ingresos - comisiones;
        
        const mesesOrdenados = Object.keys(ventasPorMes).sort();
        const labels = mesesOrdenados.map(k => {
            const [year, month] = k.split('-');
            return `${month}/${year.slice(2)}`;
        });
        const data = mesesOrdenados.map(k => ventasPorMes[k]);
        
        res.json({
            success: true,
            data: {
                ingresos,
                comisiones,
                gananciaNeta,
                ivaCobrado,
                ivaPagado: comisiones * 0.16,
                ivaAPagar: ivaCobrado - (comisiones * 0.16),
                ventasPorMes: {
                    labels,
                    data
                }
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Auditoría
app.get('/api/admin/auditoria', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { limit = 100, page = 1 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    try {
        const snapshot = await firestore.collection('auditoria')
            .orderBy('fecha', 'desc')
            .limit(parseInt(limit))
            .get();
        
        const logs = [];
        snapshot.forEach(doc => logs.push({ id: doc.id, ...doc.data() }));
        
        res.json({
            success: true,
            data: logs,
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total: logs.length
            }
        });
    } catch (error) {
        res.json({ success: true, data: [], pagination: { page: 1, limit: 100, total: 0 } });
    }
});

app.post('/api/admin/auditoria', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { accion, detalle } = req.body;
    
    if (!accion) {
        return res.status(400).json({ success: false, error: 'Acción requerida' });
    }
    
    try {
        await firestore.collection('auditoria').add({
            fecha: new Date().toISOString(),
            admin: req.user?.email || 'Sistema',
            accion,
            detalle: detalle || '',
            ip: req.ip
        });
        
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Reportes avanzados
app.post('/api/admin/reportes/generar', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { tipo, startDate, endDate, format } = req.body;
    
    if (!tipo || !startDate || !endDate) {
        return res.status(400).json({ success: false, error: 'Tipo y fechas requeridos' });
    }
    
    try {
        const inicio = new Date(startDate);
        const fin = new Date(endDate);
        fin.setHours(23, 59, 59, 999);
        
        const snapshot = await firestore.collection('pedidos').get();
        let pedidos = [];
        snapshot.forEach(doc => {
            const o = doc.data();
            const fecha = new Date(o.fecha);
            if (fecha >= inicio && fecha <= fin) {
                pedidos.push({ id: doc.id, ...o });
            }
        });
        
        let resultado = {};
        
        switch (tipo) {
            case 'ventas': {
                const total = pedidos.reduce((s, o) => s + (o.total || 0), 0);
                resultado = {
                    total,
                    cantidad: pedidos.length,
                    promedio: pedidos.length ? total / pedidos.length : 0,
                    datos: pedidos.map(o => ({
                        id: o.id,
                        cliente: o.usuario || 'Cliente',
                        total: o.total || 0,
                        fecha: o.fecha
                    }))
                };
                break;
            }
            case 'productos': {
                const prodCount = {};
                pedidos.forEach(o => {
                    (o.items || []).forEach(item => {
                        const key = item.id || item.nombre;
                        if (!prodCount[key]) {
                            prodCount[key] = { nombre: item.nombre, cantidad: 0, total: 0 };
                        }
                        prodCount[key].cantidad += item.cantidad || 1;
                        prodCount[key].total += (item.precio || 0) * (item.cantidad || 1);
                    });
                });
                const sorted = Object.values(prodCount).sort((a, b) => b.cantidad - a.cantidad);
                resultado = { productos: sorted };
                break;
            }
            case 'clientes': {
                const clientes = {};
                pedidos.forEach(o => {
                    const email = o.emailCliente || o.usuario;
                    if (!clientes[email]) {
                        clientes[email] = { nombre: o.usuario || email, email, total: 0, compras: 0 };
                    }
                    clientes[email].total += o.total || 0;
                    clientes[email].compras += 1;
                });
                const sorted = Object.values(clientes).sort((a, b) => b.total - a.total);
                resultado = { clientes: sorted };
                break;
            }
            case 'vendedores': {
                const vendedores = {};
                pedidos.forEach(o => {
                    (o.items || []).forEach(item => {
                        const prov = item.proveedor || 'Bonü';
                        if (!vendedores[prov]) {
                            vendedores[prov] = { nombre: prov, total: 0, items: 0 };
                        }
                        vendedores[prov].total += (item.precio || 0) * (item.cantidad || 1);
                        vendedores[prov].items += item.cantidad || 1;
                    });
                });
                const sorted = Object.values(vendedores).sort((a, b) => b.total - a.total);
                resultado = { vendedores: sorted };
                break;
            }
            case 'impuestos': {
                const totalIva = pedidos.reduce((s, o) => s + ((o.total || 0) * 16 / 116), 0);
                resultado = {
                    totalVentas: pedidos.reduce((s, o) => s + (o.total || 0), 0),
                    totalIVA: totalIva,
                    transacciones: pedidos.length
                };
                break;
            }
            default:
                return res.status(400).json({ success: false, error: 'Tipo de reporte inválido' });
        }
        
        res.json({ success: true, data: resultado });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Generar factura
app.post('/api/admin/factura/generar', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { orderId } = req.body;
    
    if (!orderId) {
        return res.status(400).json({ success: false, error: 'orderId requerido' });
    }
    
    try {
        const doc = await firestore.collection('pedidos').doc(orderId).get();
        
        if (!doc.exists) {
            return res.status(404).json({ success: false, error: 'Orden no encontrada' });
        }
        
        const orden = doc.data();
        const invoiceNumber = `INV-${Date.now()}-${orderId.slice(-6)}`;
        
        await firestore.collection('transacciones').add({
            ordenId: orderId,
            monto: orden.total || 0,
            pasarela: orden.pasarela || 'Facturación',
            estado: 'facturada',
            invoiceNumber,
            fecha: new Date().toISOString()
        });
        
        await firestore.collection('pedidos').doc(orderId).update({
            invoiceNumber,
            facturado: true,
            fechaFactura: new Date().toISOString()
        });
        
        await firestore.collection('auditoria').add({
            fecha: new Date().toISOString(),
            admin: req.user?.email || 'Sistema',
            accion: 'Generación de factura',
            detalle: `Factura ${invoiceNumber} generada para orden ${orderId}`,
            ip: req.ip
        });
        
        res.json({ 
            success: true, 
            invoiceNumber,
            message: `Factura ${invoiceNumber} generada correctamente`
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Stock bajo
app.get('/api/admin/inventory/low-stock', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { threshold = 5 } = req.query;
    
    try {
        const snapshot = await firestore.collection('productos').get();
        const lowStock = [];
        
        snapshot.forEach(doc => {
            const p = doc.data();
            if ((p.stock || 0) < parseInt(threshold)) {
                lowStock.push({ id: doc.id, ...p });
            }
        });
        
        res.json({ 
            success: true, 
            data: lowStock,
            count: lowStock.length
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Movimientos de inventario
app.get('/api/admin/inventory/movements', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { productId, limit = 50 } = req.query;
    
    try {
        let query = firestore.collection('inventoryMovements');
        
        if (productId) {
            query = query.where('productId', '==', productId);
        }
        
        const snapshot = await query.orderBy('createdAt', 'desc').limit(parseInt(limit)).get();
        const movements = [];
        snapshot.forEach(doc => movements.push({ id: doc.id, ...doc.data() }));
        
        res.json({ success: true, data: movements });
    } catch (error) {
        res.json({ success: true, data: [] });
    }
});

app.post('/api/admin/inventory/movement', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { productId, type, quantity, reference } = req.body;
    
    if (!productId || !type || quantity === undefined) {
        return res.status(400).json({ success: false, error: 'productId, type y quantity requeridos' });
    }
    
    try {
        const productRef = firestore.collection('productos').doc(productId);
        const productDoc = await productRef.get();
        
        if (!productDoc.exists) {
            return res.status(404).json({ success: false, error: 'Producto no encontrado' });
        }
        
        const product = productDoc.data();
        const previousStock = product.stock || 0;
        let newStock = previousStock;
        
        switch (type) {
            case 'PURCHASE':
            case 'RETURN':
                newStock = previousStock + parseInt(quantity);
                break;
            case 'SALE':
            case 'TRANSFER':
                newStock = previousStock - parseInt(quantity);
                break;
            case 'ADJUSTMENT':
                newStock = parseInt(quantity);
                break;
            default:
                return res.status(400).json({ success: false, error: 'Tipo de movimiento inválido' });
        }
        
        if (newStock < 0) {
            return res.status(400).json({ success: false, error: 'Stock insuficiente' });
        }
        
        await productRef.update({ stock: newStock });
        invalidarCacheProductos();
        
        await firestore.collection('inventoryMovements').add({
            productId,
            type,
            quantity: parseInt(quantity),
            previousStock,
            newStock,
            reference: reference || null,
            createdBy: req.user?.email || 'Sistema',
            createdAt: new Date().toISOString()
        });
        
        await firestore.collection('auditoria').add({
            fecha: new Date().toISOString(),
            admin: req.user?.email || 'Sistema',
            accion: 'Movimiento de inventario',
            detalle: `${type} - Producto: ${product.nombre}, Cantidad: ${quantity}, Stock: ${previousStock} → ${newStock}`,
            ip: req.ip
        });
        
        res.json({ 
            success: true, 
            message: 'Movimiento registrado',
            previousStock,
            newStock
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Admin endpoints existentes
app.get('/api/admin/trafico', verificarAdmin, async (req, res) => {
    if (!firestore) return res.json({ total: 0, hoy: 0, mes: 0, unicos: 0 });
    
    try {
        const snap = await firestore.collection('trafico').get();
        const hoy = new Date().toISOString().split('T')[0];
        let total = 0, hoyCount = 0;
        const dispositivosVistos = new Set();
        
        snap.forEach(doc => { 
            const d = doc.data();
            /* [VISITAS-OWNER 2026-11-20] las visitas del dueño (esAdmin) no cuentan en nada */
            if (d.esAdmin === true) return;
            total++; 
            if (d.fecha?.startsWith(hoy)) hoyCount++; 
            /* [VISITAS-UNICAS 2026-11-20] únicos = dispositivos distintos (deviceId);
               si el registro no trae deviceId, cae a la IP como respaldo */
            const dv = (d.deviceId || '').trim();
            if (dv) dispositivosVistos.add(dv);
            else if (d.ip) dispositivosVistos.add('ip:' + d.ip);
        });
        
        res.json({ total, hoy: hoyCount, mes: total, unicos: dispositivosVistos.size });
    } catch (error) { 
        res.json({ total: 0, hoy: 0, mes: 0, unicos: 0 }); 
    }
});

/* [VISITAS-OWNER 2026-11-20] poner el contador de visitas en CERO y borrar el historial de trafico */
app.post('/api/admin/reset-visitas', verificarAdmin, async (req, res) => {
    if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    try {
        let borrados = 0;
        for (;;) {
            const snap = await firestore.collection('trafico').limit(400).get();
            if (snap.empty) break;
            const batch = firestore.batch();
            snap.forEach(doc => batch.delete(doc.ref));
            await batch.commit();
            borrados += snap.size;
        }
        await firestore.collection('config').doc('visitas').set({ count: 0, lastVisit: new Date().toISOString() }, { merge: true });
        res.json({ success: true, borrados, count: 0 });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/admin/ordenes', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const { estado, limit = 50 } = req.query;
        let query = firestore.collection('pedidos');
        
        if (estado) query = query.where('estado', '==', estado);
        
        const snapshot = await query.orderBy('fecha', 'desc').limit(parseInt(limit)).get();
        const ordenes = [];
        
        snapshot.forEach(doc => ordenes.push({ id: doc.id, ...doc.data() }));
        
        res.json({ success: true, total: ordenes.length, ordenes });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.patch('/api/admin/ordenes/:id/estado', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { estado } = req.body;
    const validos = ['pendiente', 'pagado', 'enviado', 'entregado', 'cancelado', 'devuelto'];
    
    if (!validos.includes(estado)) {
        return res.status(400).json({ success: false, error: 'Estado inválido' });
    }
    
    try {
        const ordenRef = firestore.collection('pedidos').doc(req.params.id);
        
        if (!(await ordenRef.get()).exists) {
            return res.status(404).json({ success: false, error: 'Orden no encontrada' });
        }
        
        await ordenRef.update({ 
            estado, 
            fechaActualizacion: new Date().toISOString() 
        });
        
        res.json({ success: true, mensaje: 'Estado actualizado' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.delete('/api/admin/ordenes/:id', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        await firestore.collection('pedidos').doc(req.params.id).delete();
        res.json({ success: true, mensaje: 'Orden eliminada' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/admin/ordenes', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { usuario, items, direccion, total, pasarela, customerEmail } = req.body;
    
    if (!items?.length || !total) {
        return res.status(400).json({ success: false, error: 'items y total requeridos' });
    }
    
    try {
        const ordenId = `ORD-${generarId()}`;
        const orden = {
            id: ordenId,
            usuario: usuario || 'Invitado',
            items: items.map(item => ({ ...item, precio: item.precioFinal || item.precio || 0 })),
            direccion: direccion || {},
            total: parseFloat(total),
            pasarela: pasarela || 'Manual',
            estado: 'pagado',
            emailCliente: customerEmail || direccion?.email,
            fecha: new Date().toISOString(),
            tipo: 'manual'
        };
        
        await firestore.collection('pedidos').doc(ordenId).set(orden);
        
        await firestore.collection('transacciones').add({
            ordenId,
            monto: orden.total,
            pasarela: orden.pasarela,
            estado: 'pagado',
            fecha: new Date().toISOString()
        });
        
        if (orden.emailCliente) {
            sendConfirmationEmail({
                orderId: orden.id,
                customerEmail: orden.emailCliente,
                customerName: usuario || 'Cliente',
                total: orden.total,
                items: orden.items,
                shippingAddress: direccion,
                paymentMethod: pasarela,
                date: orden.fecha
            }).catch(err => console.error('Error email:', err.message));
        }
        
        res.json({ success: true, orden });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/admin/usuarios', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const snapshot = await firestore.collection('clientes').limit(100).get();
        const usuarios = [];
        
        snapshot.forEach(doc => usuarios.push({ id: doc.id, ...doc.data() }));
        
        res.json({ success: true, usuarios });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.get('/api/admin/transacciones', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const snapshot = await firestore.collection('transacciones')
            .orderBy('fecha', 'desc')
            .limit(100)
            .get();
        
        const transacciones = [];
        snapshot.forEach(doc => transacciones.push({ id: doc.id, ...doc.data() }));
        
        res.json({ success: true, transacciones });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.get('/api/admin/productos', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const snapshot = await firestore.collection('productos').limit(200).get();
        const productos = [];
        
        snapshot.forEach(doc => productos.push({ id: doc.id, ...doc.data() }));
        
        res.json({ success: true, productos });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.patch('/api/admin/productos/:id', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const productRef = firestore.collection('productos').doc(req.params.id);
        
        if (!(await productRef.get()).exists) {
            return res.status(404).json({ success: false, error: 'Producto no encontrado' });
        }
        
        await productRef.update({ 
            ...req.body, 
            fechaActualizacion: new Date().toISOString() 
        });
        invalidarCacheProductos();
        
        res.json({ success: true, mensaje: 'Producto actualizado' });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.delete('/api/admin/productos/:id', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        await firestore.collection('productos').doc(req.params.id).delete();
        invalidarCacheProductos();
        res.json({ success: true, mensaje: 'Producto eliminado' });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.get('/api/admin/cupones', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const snapshot = await firestore.collection('cupones').get();
        const cupones = [];
        
        snapshot.forEach(doc => cupones.push({ id: doc.id, ...doc.data() }));
        
        res.json({ success: true, cupones });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.post('/api/admin/cupones', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { codigo, descuento, minimoCompra, expira, usosMax } = req.body;
    
    if (!codigo || !descuento) {
        return res.status(400).json({ success: false, error: 'Código y descuento requeridos' });
    }
    
    try {
        const cuponRef = await firestore.collection('cupones').add({
            codigo: codigo.toUpperCase(),
            descuento: parseInt(descuento),
            minimoCompra: parseFloat(minimoCompra) || 0,
            expira: expira || null,
            usosMax: parseInt(usosMax) || null,
            usos: 0,
            activo: true,
            fechaCreacion: new Date().toISOString()
        });
        
        res.json({ success: true, id: cuponRef.id, mensaje: 'Cupón creado' });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.delete('/api/admin/cupones/:id', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        await firestore.collection('cupones').doc(req.params.id).delete();
        res.json({ success: true, mensaje: 'Cupón eliminado' });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.get('/api/admin/withdraw-requests', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const snapshot = await firestore.collection('withdrawRequests')
            .orderBy('fecha', 'desc')
            .limit(50)
            .get();
        
        const requests = [];
        snapshot.forEach(doc => requests.push({ id: doc.id, ...doc.data() }));
        
        res.json({ success: true, requests });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.patch('/api/admin/withdraw-requests/:id', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    const { estado } = req.body;
    const validos = ['pendiente', 'aprobado', 'pagado', 'rechazado'];
    
    if (!validos.includes(estado)) {
        return res.status(400).json({ success: false, error: 'Estado inválido' });
    }
    
    try {
        await firestore.collection('withdrawRequests').doc(req.params.id).update({
            estado,
            fechaActualizacion: new Date().toISOString()
        });
        
        res.json({ success: true, mensaje: 'Estado actualizado' });
    } catch (error) { 
        res.status(500).json({ success: false, error: error.message }); 
    }
});

app.get('/api/admin/dashboard', verificarAdmin, async (req, res) => {
    if (!firestore) {
        return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    }
    
    try {
        const [pedidosSnap, productosSnap, usuariosSnap] = await Promise.all([
            firestore.collection('pedidos').get(),
            firestore.collection('productos').get(),
            firestore.collection('clientes').get()
        ]);
        
        const ordenes = [];
        pedidosSnap.forEach(doc => ordenes.push({ id: doc.id, ...doc.data() }));
        
        const hoy = new Date().toISOString().split('T')[0];
        const estados = { pendiente: 0, pagado: 0, enviado: 0, cancelado: 0 };
        let montoTotal = 0;
        
        ordenes.forEach(o => { 
            montoTotal += o.total || 0; 
            if (estados[o.estado] !== undefined) estados[o.estado]++; 
        });
        
        res.json({
            success: true,
            resumen: {
                totalOrdenes: ordenes.length,
                ordenesHoy: ordenes.filter(o => o.fecha?.startsWith(hoy)).length,
                totalUsuarios: usuariosSnap.size,
                totalProductos: productosSnap.size,
                montoTotal
            },
            ordenes: { estados }
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/admin/set-role', verificarAdmin, async (req, res) => {
    const { uid, email } = req.body;
    
    if (!uid && !email) {
        return res.status(400).json({ error: 'Se requiere uid o email' });
    }
    
    try {
        const user = uid 
            ? await admin.auth().getUser(uid) 
            : await admin.auth().getUserByEmail(email);
        
        await admin.auth().setCustomUserClaims(user.uid, { admin: true });
        
        if (firestore) {
            await firestore.collection('admins').doc(user.uid).set({
                email: user.email,
                nombre: user.displayName || user.email,
                asignado: new Date().toISOString()
            });
        }
        
        console.log(`✅ ${user.email} (${user.uid}) ahora es ADMIN`);
        
        res.json({ 
            success: true, 
            message: `✅ ${user.email} ahora es administrador`, 
            uid: user.uid, 
            email: user.email 
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

/* ========== OPEN GRAPH [SHARE-IMG 2026-11-19] ==========
   Vista previa al compartir: la IMAGEN DEL PRODUCTO sí sale en WhatsApp/Facebook/TikTok.
   Por qué no salía (probado en producción con productos reales):
   1) Los productos de vendedor guardan un campo "id" interno (número): el botón compartía
      ESE número y el endpoint no encontraba el documento → WhatsApp solo veía el enlace.
      Ahora si el id no es un documento, se busca por el campo id interno (respaldo).
   2) Datos raros (descripcion de otro tipo, nombre nulo) tiraban un error y caían al
      redirect de la home → sin vista previa. Ahora todo se convierte a texto seguro.
   3) La imagen iba sin normalizar (http://, relativa) y sin optimizar. Ahora siempre
      https absoluta y pasada por Cloudinary si está configurado (poca peso = WhatsApp
      la descarga rápido y sí la muestra).
   4) Etiquetas completas og:* + twitter:* + precio, HTML escapado y cache corto (10 min)
      para que las correcciones se reflejen rápido en las redes. */
function ogEsc(s) { return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
function ogImagenProducto(p) {
    let im = '';
    if (Array.isArray(p.imagenes) && p.imagenes.length) im = p.imagenes[0];
    else if (typeof p.imagenes === 'string' && p.imagenes.trim()) im = p.imagenes;
    else if (typeof p.imagen === 'string' && p.imagen.trim()) im = p.imagen;
    else if (typeof p.imagenUrl === 'string' && p.imagenUrl.trim()) im = p.imagenUrl;
    else if (typeof p.thumbnail === 'string' && p.thumbnail.trim()) im = p.thumbnail;
    im = String(im || '').trim();
    if (im.startsWith('//')) im = 'https:' + im;
    else if (im.startsWith('/')) im = 'https://xn--bon-joa.com' + im;
    else if (/^http:\/\//i.test(im)) im = 'https://' + im.slice(7);
    if (!/^https:\/\/\S+$/i.test(im)) im = 'https://xn--bon-joa.com/og-image.jpg';
    /* [SHARE-IMG2 2026-11-19] Imágenes pesadas: WhatsApp a veces omite la imagen si pesa mucho
       (en el catálogo real: 53 de 429 pasan de 600KB — 42 de AliExpress y 11 de CJ — y WhatsApp
       las salta en silencio). Los CDNs de los proveedores permiten pedir una versión reducida
       SIN servicios externos ni dependencias nuevas. Verificado EN VIVO sobre el catálogo
       completo: 177 alicdn con sufijo _640x640.jpg = 177 OK (0 errores, 87.9MB -> 36.2MB,
       pesadas 42 -> 7) y cj con x-oss-process = todas OK (1196KB -> 131KB). */
    try {
        if (/ae01\.alicdn\.com\//i.test(im) && /\.(jpg|jpeg|png)(\?|$)/i.test(im) && !/_\d+x\d+\.(jpg|jpeg|png)/i.test(im)) {
            /* AliExpress: conserva la extensión original y añade el sufijo de miniatura:
               xxx.jpg -> xxx.jpg_640x640.jpg (xxx.png -> xxx.png_640x640.jpg) */
            im = im.replace(/\.(jpg|jpeg|png)(\?|$)/i, function (m0, ext, q) { return '.' + ext + '_640x640.jpg' + (q || ''); });
        } else if (/\.cjdropshipping\.com\//i.test(im) && !/x-oss-process=/i.test(im)) {
            /* CJ Dropshipping (cf. y oss-cf.): buckets Alibaba OSS con procesamiento nativo */
            im += (im.indexOf('?') === -1 ? '?' : '&') + 'x-oss-process=image/resize,w_640/quality,q_80';
        }
    } catch (e) {}
    /* Cloudinary achica la imagen (f_auto,q_auto): WhatsApp descarta imágenes muy pesadas */
    try { const opt = getOptimizedImageUrl(im, 800, 800); if (opt) im = opt; } catch (e) {}
    return im;
}
async function ogBuscarProducto(idRaw) {
    const id = String(idRaw || '').trim().substring(0, 150);
    if (!id) return null;
    /* 1) Documento directo (id real de Firestore) */
    const direct = await firestore.collection('productos').doc(id).get();
    if (direct.exists) return Object.assign({}, direct.data(), { id: direct.id });
    /* 2) Respaldo: productos de vendedor con su propio campo id (número o texto) */
    if (/^\d+$/.test(id)) {
        const qN = await firestore.collection('productos').where('id', '==', Number(id)).limit(1).get().catch(() => null);
        if (qN && !qN.empty) return Object.assign({}, qN.docs[0].data(), { id: qN.docs[0].id });
    }
    const qS = await firestore.collection('productos').where('id', '==', id).limit(1).get().catch(() => null);
    if (qS && !qS.empty) return Object.assign({}, qS.docs[0].data(), { id: qS.docs[0].id });
    return null;
}
app.get('/og/producto/:id', async (req, res) => {
    const SITE = 'https://xn--bon-joa.com';
    if (!firestore) return res.redirect(SITE);
    try {
        const p = await ogBuscarProducto(req.params.id);
        if (!p) return res.redirect(SITE);
        const nombre = ogEsc(String(p.nombre || 'Producto Bonü').replace(/\s+/g, ' ').trim().substring(0, 120) || 'Producto Bonü');
        const precio = Number(p.precioFinal || p.precio || 0);
        const descTxt = ogEsc(String(p.descripcion || '').replace(/\s+/g, ' ').trim().substring(0, 160));
        const descripcion = (precio > 0 ? '$' + precio.toFixed(2) + ' MXN · ' : '') + (descTxt || 'Compra en Bonü con cashback y envío gratis');
        /* [SHARE-IMG3 2026-11-21] CAUSA RAÍZ (verificada en vivo): AliExpress sirve TODAS sus
           imágenes en formato WebP y WhatsApp NO muestra WebP en las vistas previas de enlaces
           -> por eso el título y precio salían pero la imagen NUNCA.
           [SHARE-IMG4 2026-11-21] La imagen AHORA la sirve este MISMO backend en /img-p/…:
           WhatsApp le pide la imagen a bonu-backend.onrender.com (dominio que YA le funciona,
           es de donde leyó título y precio). El backend la pide al conversor wsrv.nl
           (AliExpress WebP -> JPEG 640x640 real) y la ENTREGA ya convertida.
           Antes WhatsApp iba DIRECTO al conversor y ahí se podía atorar: wsrv.nl tiene
           protección anti-bots (Cloudflare) que puede rechazar al rastreador de WhatsApp.
           Además la URL queda limpia, sin signos &, y con cache de 24 h. */
        /* [SHARE-IMG5 2026-11-21] El sufijo ?k=SI5 hace que la URL de la imagen sea NUEVA
           para WhatsApp aunque la página ya se haya compartido antes: WhatsApp guarda en
           memoria el resultado de cada URL que ya rastreó (imagen incluida); con el
           sufijo, ninguna caché vieja puede tapar la imagen. El backend ignora ese
           parámetro: sirve la misma imagen JPEG 640x640 igual de rápido. */
        const imagen = ogEsc('https://bonu-backend.onrender.com/img-p/' + encodeURIComponent(String(p.id || req.params.id)) + '.jpg?k=SI5');
        /* [SHARE-IMG 2026-11-19] el redirect lleva el id REAL del documento (p.id): así los enlaces
           viejos compartidos con el id interno del vendedor aterrizan bien en la página del producto.
           [SHARE-IMG3 2026-11-21] Además se quitaron 2 etiquetas que ROMPÍAN la vista previa:
           1) <meta http-equiv="refresh">: el rastreador de WhatsApp/Facebook SIGUE ese refresh y
              terminaba leyendo la página genérica de la tienda (que no tiene la imagen del producto).
           2) og:url apuntaba a esa misma página genérica y el rastreador re-rastrea la "canónica".
              Sin og:url, la vista previa usa los datos de ESTA página (los correctos).
           Para las personas sigue igual: el JavaScript las manda a la página del producto. */
        const url = SITE + '/producto/' + encodeURIComponent(String(p.id || req.params.id));
        const metaPrecio = precio > 0 ? '\n        <meta property="product:price:amount" content="' + precio.toFixed(2) + '">\n        <meta property="product:price:currency" content="MXN">' : '';
        res.set('Cache-Control', 'public, max-age=600');
        res.send(`<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>${nombre} | Bonü</title>
        <meta property="og:type" content="product">
        <meta property="og:site_name" content="Bonü.com">
        <meta property="og:locale" content="es_MX">
        <meta property="og:title" content="${nombre}">
        <meta property="og:description" content="${descripcion}">
        <meta property="og:image" content="${imagen}">
        <meta property="og:image:width" content="640">
        <meta property="og:image:height" content="640">
        <meta property="og:image:alt" content="${nombre}">${metaPrecio}
        <meta name="twitter:card" content="summary_large_image">
        <meta name="twitter:title" content="${nombre}">
        <meta name="twitter:description" content="${descripcion}">
        <meta name="twitter:image" content="${imagen}">
        </head><body><p>Abriendo el producto en Bonü…</p><script>window.location.replace(${JSON.stringify(url)});</script></body></html>`);
    } catch (e) {
        console.error('❌ Error og/producto:', e.message);
        res.redirect('https://xn--bon-joa.com');
    }
});
/* [FIX-OG 2026-11-17] Alias /p/:id — los enlaces viejos compartidos antes del fix siguen teniendo vista previa */
app.get('/p/:id', (req, res) => res.redirect(301, `/og/producto/${encodeURIComponent(req.params.id)}`));

/* ========== [SHARE-IMG4 2026-11-21] IMAGEN DE PRODUCTO SERVIDA POR EL PROPIO BACKEND ========== *
 * WhatsApp ya llega bien a bonu-backend.onrender.com (leyó título y precio desde siempre).
 * Antes la imagen venía de un dominio ajeno (conversor) y podía ser rechazada por su
 * protección anti-bots. Ahora: WhatsApp pide la imagen AQUÍ, este backend la pide al
 * conversor (AliExpress WebP -> JPEG 640x640) y la entrega YA convertida.
 * Cache en memoria 6 h (respuesta casi instantánea) + cache para WhatsApp 24 h.
 * Si algo falla, entrega el logo de Bonü (JPEG, rápido, siempre disponible). */
const _imgP = new Map(); /* id -> { buf, ts } */
app.get('/img-p/:archivo', async (req, res) => {
    const id = String(req.params.archivo || '').replace(/\.jpe?g$/i, '').substring(0, 150);
    const LOGO = 'https://xn--bon-joa.com/og-image.jpg';
    try {
        const c = _imgP.get(id);
        if (c && (Date.now() - c.ts) < 6 * 3600 * 1000) {
            res.set('Content-Type', 'image/jpeg');
            res.set('Cache-Control', 'public, max-age=86400');
            return res.send(c.buf);
        }
        const p = await ogBuscarProducto(id);
        const imgOg = p ? ogImagenProducto(p) : '';
        const destino = /^https:\/\//i.test(imgOg) ? 'https://wsrv.nl/?url=' + encodeURIComponent(imgOg) + '&w=640&output=jpg&we' : LOGO;
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 15000);
        const r = await fetch(destino, { signal: ctl.signal });
        clearTimeout(t);
        if (!r.ok) throw new Error('conversor HTTP ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        if (!buf.length || buf.length > 5 * 1024 * 1024) throw new Error('imagen con peso raro');
        if (_imgP.size > 120) _imgP.delete(_imgP.keys().next().value);
        _imgP.set(id, { buf, ts: Date.now() });
        res.set('Content-Type', 'image/jpeg');
        res.set('Cache-Control', 'public, max-age=86400');
        return res.send(buf);
    } catch (e) {
        console.error('❌ img-p ' + id + ':', e.message);
        return res.redirect(302, LOGO);
    }
});
/* ========== ALIEXPRESS DROPSHIPPING (API REAL) ========== */
const AE_KEY = process.env.ALIEXPRESS_APP_KEY || '';
const AE_SECRET = process.env.ALIEXPRESS_APP_SECRET || '';
let AE_TOKEN = process.env.ALIEXPRESS_ACCESS_TOKEN || '';
const AE_API_URL = 'https://api-sg.aliexpress.com/sync';

/* FIX 1: firma oficial de AliExpress Open Platform con sign_method=sha256.
   HMAC-SHA256 donde la CLAVE es el app_secret y el MENSAJE es la concatenación
   ordenada "key1value1key2value2..." — SIN envolver el string con el secret
   (eso era el estilo MD5 y producía el error de firma inválida).
   Los parámetros con valor vacío no participan en la firma.
   Si el gateway rechazara ese estilo, aeLlamar() reintenta automáticamente con la
   variante que antepone el nombre del API y memoriza el modo válido (AE_SIGN_MODE). */
let AE_SIGN_MODE = 'plain';

function aeFirmar(params, metodo) {
    const sorted = Object.keys(params)
        .filter(k => params[k] !== undefined && params[k] !== null && params[k] !== '')
        .sort();
    let base = sorted.map(k => k + params[k]).join('');
    if (AE_SIGN_MODE === 'prepend' && metodo) base = metodo + base;
    return crypto.createHmac('sha256', AE_SECRET).update(base, 'utf8').digest('hex').toUpperCase();
}

function aeEsErrorFirma(data) {
    const er = data && data.error_response;
    if (!er) return false;
    return /sign|signature|签名/i.test(`${er.msg || ''} ${er.sub_msg || ''} ${er.sub_code || ''}`);
}

async function aePost(params) {
    const qs = new URLSearchParams(params).toString();
    const resp = await fetch(`${AE_API_URL}?${qs}`, { method: 'POST' });
    if (!resp.ok) throw new Error(`AliExpress HTTP ${resp.status}`);
    return resp.json();
}

async function aeLlamar(metodo, paramsNegocio = {}) {
    const token = await aeTokenFresco();
    const construir = () => {
        const params = {
            method: metodo,
            app_key: AE_KEY,
            timestamp: Date.now(),
            format: 'json',
            v: '2.0',
            sign_method: 'sha256',
            ...paramsNegocio
        };
        if (token) params.session = token; // sin token no se envía session (evita firmar un vacío)
        delete params.sign;
        params.sign = aeFirmar(params, metodo);
        return params;
    };
    let data = await aePost(construir());
    if (aeEsErrorFirma(data)) {
        const modoPrevio = AE_SIGN_MODE;
        AE_SIGN_MODE = modoPrevio === 'plain' ? 'prepend' : 'plain';
        console.warn(`⚠️ AliExpress rechazó la firma (modo "${modoPrevio}"). Reintentando con modo "${AE_SIGN_MODE}"...`);
        const data2 = await aePost(construir());
        if (aeEsErrorFirma(data2)) {
            AE_SIGN_MODE = modoPrevio;
            console.error('❌ AliExpress: la firma falló en ambos modos. Revisa ALIEXPRESS_APP_SECRET.');
        }
        return data2;
    }
    return data;
}

function extraerIdAliexpress(texto) {
    const t = String(texto || '').trim();
    if (/^\d+$/.test(t)) return t;
    const m = t.match(/item\/(\d+)\.html/) || t.match(/product\/(\d+)/);
    return m ? m[1] : t;
}
/* ========== TOKENS ALIEXPRESS: CANJE + AUTO-RENOVACIÓN ========== */
const AE_REDIRECT_URI = process.env.ALIEXPRESS_REDIRECT_URI || 'https://bonu-backend.onrender.com/api/aliexpress/callback';
const AE_AUTORIZAR_URL = `https://api-sg.aliexpress.com/oauth/authorize?response_type=code&force_auth=true&client_id=${encodeURIComponent(AE_KEY)}&redirect_uri=${encodeURIComponent(AE_REDIRECT_URI)}&sp=ae`;

async function aeLeerTokens() {
    if (!firestore) return null;
    try {
        const d = await firestore.collection('config').doc('aliexpress_tokens').get();
        return d.exists ? d.data() : null;
    } catch (e) { return null; }
}

let AE_RENOVANDO = null;          // lock: evita refreshes concurrentes
let aeUltimoIntentoRefresh = 0;   // throttle: no martillar si el refresh_token ya murió

async function aeGuardarTokens(data) {
    const ahora = Date.now();
        let accessExpira = Number(data.expire_time) || (ahora + (Number(data.expires_in) || 6 * 86400) * 1000);
    let refreshExpira = Number(data.refresh_token_valid_time) || (ahora + (Number(data.refresh_expires_in) || 25 * 86400) * 1000);
    if (accessExpira < 1e12) accessExpira *= 1000;   // por si viniera en segundos
    if (refreshExpira < 1e12) refreshExpira *= 1000;
    const registro = {
        access_token: data.access_token,
        access_expira: accessExpira,
        refresh_expira: refreshExpira,
        emitido: ahora
    };
    if (data.refresh_token) registro.refresh_token = data.refresh_token; // no borra el refresh_token previo si la respuesta no lo trae
    if (firestore) await firestore.collection('config').doc('aliexpress_tokens').set(registro, { merge: true });
    AE_TOKEN = registro.access_token;
    return registro;
}

/* Normaliza la respuesta de token: plana, dentro de result (objeto/string),
   o envuelta al estilo GOP: {"/auth/token/create_response": {...}} o
   {"/auth/token/refresh_response": {...}} — aquí se desenrolla la envoltura. */
function aeExtraerTokenPayload(d) {
    if (!d) return null;
    if (typeof d.result === 'string') { try { return JSON.parse(d.result); } catch (_) { return null; } }
    if (d.result && typeof d.result === 'object' && d.result.access_token) return d.result;
    if (d.access_token) return d;
    for (const k of Object.keys(d)) {
        if (k.endsWith('_response') && d[k] && typeof d[k] === 'object' && d[k].access_token) return d[k];
    }
    return null;
}
async function aeTokenFresco() {
    const t = await aeLeerTokens();
    if (!t || !t.access_token) return AE_TOKEN;
    /* FIX 2: el access_token de AliExpress vive 7 días (app en Test) o 30 días (app Online)
       y el refresh_token 30/180 días. Antes se refrescaba hasta el día 40, cuando ambos ya
       habían expirado. Ahora se guardan las expiraciones reales en Firestore y se renueva
       automáticamente cuando al access token le queda menos de 24 h. */
    const porExpirar = !t.access_expira || (t.access_expira - Date.now()) < 24 * 3600 * 1000;
    const refreshValido = !!t.refresh_token && (!t.refresh_expira || t.refresh_expira > Date.now());
    const hacePoco = (Date.now() - aeUltimoIntentoRefresh) < 10 * 60 * 1000;
    if (porExpirar && refreshValido && !hacePoco) {
        if (AE_RENOVANDO) return AE_RENOVANDO; // otra petición ya está renovando
        aeUltimoIntentoRefresh = Date.now();
                AE_RENOVANDO = (async () => {
            try {
                console.log('🔄 Renovando token AliExpress automáticamente (expira pronto)...');
                const d = await aePostFirmado('/auth/token/refresh', { refresh_token: t.refresh_token });
                const payload = aeExtraerTokenPayload(d);
                if (payload && payload.access_token) {
                    await aeGuardarTokens(payload);
                    console.log('✅ Token AliExpress renovado');
                    return payload.access_token;
                }
                console.warn('⚠️ Refresh AliExpress falló:', JSON.stringify(d).slice(0, 300));
                return t.access_token;
            } catch (e) {
                console.warn('⚠️ Error refresh:', e.message);
                return t.access_token;
            } finally {
                AE_RENOVANDO = null;
            }
        })();
        return AE_RENOVANDO;
    }
    return t.access_token;
}

/* POST firmado genérico al gateway /sync (protocolo GOP de openservice).
   Lo usan /auth/token/create (canje) y /auth/token/refresh (renovación):
   en la plataforma nueva NO existe /oauth/token, los tokens se piden
   como APIs firmadas igual que los demás endpoints. */
async function aePostFirmado(metodo, paramsNegocio = {}) {
    const construir = () => {
        const params = {
            method: metodo,
            app_key: AE_KEY,
            timestamp: Date.now(),
            format: 'json',
            v: '2.0',
            sign_method: 'sha256',
            ...paramsNegocio
        };
        delete params.sign;
        params.sign = aeFirmar(params, metodo);
        return params;
    };
    let data = await aePost(construir());
    if (aeEsErrorFirma(data)) {
        const modoPrevio = AE_SIGN_MODE;
        AE_SIGN_MODE = modoPrevio === 'plain' ? 'prepend' : 'plain';
        console.warn(`⚠️ AliExpress rechazó la firma (modo "${modoPrevio}") en ${metodo}. Reintentando con modo "${AE_SIGN_MODE}"...`);
        const data2 = await aePost(construir());
        if (aeEsErrorFirma(data2)) {
            AE_SIGN_MODE = modoPrevio;
            console.error('❌ AliExpress: la firma falló en ambos modos. Revisa ALIEXPRESS_APP_SECRET.');
        }
        return data2;
    }
    return data;
}
// Canjea un code de autorización por tokens y los guarda (API oficial /auth/token/create).
async function aeCanjearCode(code) {
    const d = await aePostFirmado('/auth/token/create', { code: String(code).trim() });
    console.log('🔍 RAW canje:', JSON.stringify(d).slice(0, 800));
    if (d.error_response) {
        const er = d.error_response;
        throw new Error('AliExpress rechazó el code: ' + (er.sub_msg || er.msg || JSON.stringify(er).slice(0, 200)));
    }
    if (d.code !== undefined && String(d.code) !== '0') {
        throw new Error(('AliExpress rechazó el code: ' + (d.msg || '') + ' ' + (d.sub_msg || '')).trim());
    }
    const payload = aeExtraerTokenPayload(d);
    if (!payload || !payload.access_token) {
        throw new Error('Respuesta sin access_token: ' + JSON.stringify(d).slice(0, 300));
    }
    await aeGuardarTokens(payload);
    console.log('✅ Token AliExpress canjeado y guardado');
    return payload;
}
app.post('/api/admin/aliexpress/token/canjear', verificarAdmin, async (req, res) => {
    const { code } = req.body || {};
    if (!code) return res.status(400).json({ success: false, error: 'Falta el code' });
    if (!AE_KEY || !AE_SECRET) return res.status(500).json({ success: false, error: 'Credenciales AliExpress no configuradas' });
    try {
        await aeCanjearCode(code);
        res.json({ success: true, message: 'Token canjeado y guardado. Auto-renovación activa.' });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* FIX 4a: endpoint de estado que consume el frontend ("Conectar token AliExpress").
   Antes NO existía: el modal se quedaba en "Cargando..." y el botón de autorización estaba muerto. */
app.get('/api/admin/aliexpress/token/estado', verificarAdmin, async (req, res) => {
    if (!AE_KEY || !AE_SECRET) {
        return res.status(500).json({ success: false, error: 'Credenciales AliExpress no configuradas (ALIEXPRESS_APP_KEY / ALIEXPRESS_APP_SECRET)' });
    }
    try {
        const t = await aeLeerTokens();
        const autoRenovacion = !!(t?.refresh_token && (t.refresh_expira || 0) > Date.now());
        res.json({
            success: true,
            hayTokenFirestore: !!t?.access_token,
            hayTokenEnv: !!AE_TOKEN,
            diasDesde: t?.emitido ? Math.floor((Date.now() - t.emitido) / 86400000) : null,
            accessExpiraEnHoras: t?.access_expira ? Math.max(0, Math.floor((t.access_expira - Date.now()) / 3600000)) : null,
            autoRenovacion,
            necesitaReautorizar: !!t && !autoRenovacion && (t.access_expira || 0) <= Date.now(),
            autorizarUrl: AE_AUTORIZAR_URL,
            redirectUri: AE_REDIRECT_URI
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* FIX 4b: Callback OAuth de AliExpress.
   La consola de autorización redirige aquí tras el login: ?code=XXXX
   El code expira en 30 minutos, así que se canjea inmediatamente y se guardan los
   tokens (sin requerir sesión admin: es un redirect del navegador de AliExpress). */
app.get('/api/aliexpress/callback', async (req, res) => {
    const { code, error, error_description } = req.query;
    if (error) return res.status(400).send(`❌ Error de autorización AliExpress: ${error_description || error}`);
    if (!code) return res.status(400).send('Falta el parámetro code');
    if (!AE_KEY || !AE_SECRET) return res.status(500).send('Credenciales AliExpress no configuradas en el servidor');
    try {
        await aeCanjearCode(code);
        res.send('<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>Bonü · AliExpress</title></head><body style="font-family:sans-serif;text-align:center;padding:3rem;"><h1>✅ AliExpress conectado</h1><p>Token canjeado y guardado con auto-renovación. Ya puedes cerrar esta ventana y volver al panel de Bonü.</p></body></html>');
    } catch (e) {
        console.error('❌ Error canjeando code en callback AliExpress:', e.message);
        res.status(500).send('❌ Error canjeando el token: ' + e.message);
    }
});

app.get('/api/admin/aliexpress/producto', verificarAdmin, async (req, res) => {
    if (!AE_KEY || !AE_SECRET) {
        return res.status(500).json({ success: false, error: 'Credenciales AliExpress no configuradas en el servidor' });
    }
    const tokenDisponible = await aeTokenFresco();
    if (!tokenDisponible) {
        return res.status(500).json({ success: false, error: 'No hay token de AliExpress. Autoriza la app y canjea el code primero.' });
    }
    const raw = req.query.id || '';
    if (!raw) return res.status(400).json({ success: false, error: 'Falta id o URL del producto' });
    const productId = extraerIdAliexpress(raw);
    if (!productId) return res.status(400).json({ success: false, error: 'No pude extraer el ID del producto de: ' + raw });

    /* Busca una clave a CUALQUIER profundidad del objeto. La respuesta real de
       aliexpress.ds.product.get cambia de forma según versión/región: a veces
       anida todo en result.item y a veces los DTOs cuelgan directo de result.
       Esto hace el mapeo inmune a esas diferencias (v9). */
    const buscar = (obj, clave, prof = 0) => {
        if (!obj || typeof obj !== 'object' || prof > 8) return undefined;
        if (obj[clave] !== undefined) return obj[clave];
        for (const k of Object.keys(obj)) {
            const v = obj[k];
            if (v && typeof v === 'object') {
                const hallado = buscar(v, clave, prof + 1);
                if (hallado !== undefined) return hallado;
            }
        }
        return undefined;
    };

    try {
        const data = await aeLlamar('aliexpress.ds.product.get', {
            product_id: productId,
            ship_to_country: 'MX',
            target_currency: 'MXN',
            target_language: 'es'
        });
        console.log('🔍 RAW AliExpress:', JSON.stringify(data).slice(0, 1500));
        if (data.error_response) {
            const er = data.error_response;
            return res.status(400).json({
                success: false,
                error: `AliExpress gateway: ${er.msg || 'error'} ${er.sub_msg || ''}`,
                codigo: er.code
            });
        }
        const r = data?.aliexpress_ds_product_get_response || {};
        if (r.error_response) {
            return res.status(400).json({
                success: false,
                error: `AliExpress: ${r.error_response.msg || 'error'} ${r.error_response.sub_msg || ''}`,
                codigo: r.error_response.code
            });
        }
        const result = r.result || {};
        if (!result || typeof result !== 'object' || Object.keys(result).length === 0) {
            return res.status(400).json({
                success: false,
                error: `AliExpress no devolvió datos del producto ${productId} (código ${result.error_code || '?'}).`,
                raw: JSON.stringify(data).slice(0, 2000)
            });
        }

        /* ---------- MAPEO ANTIFRÁGIL v9 (basado en la respuesta REAL) ---------- */

        // 1) Nombre e imágenes base (ae_item_base_info_dto, donde sea que esté)
        const base = buscar(result, 'ae_item_base_info_dto') || {};
        let nombre = base.subject || buscar(result, 'subject') || '';

        let imagenes = [];
        const urlsImg = base.image_urls ?? buscar(result, 'image_urls');
        if (Array.isArray(urlsImg)) imagenes = urlsImg.filter(Boolean);
        else if (typeof urlsImg === 'string') imagenes = urlsImg.split(';').filter(Boolean);

        // 2) Galería (ae_media_dtos) por si base.image_urls viene vacío
        if (!imagenes.length) {
            const media = buscar(result, 'ae_media_dtos');
            const lista = media?.ae_media_v_o || media?.medias || [];
            for (const m of (Array.isArray(lista) ? lista : [])) {
                if (m.media_url) imagenes.push(m.media_url);
            }
        }

        // 3) SKUs / variantes — clave confirmada en la respuesta real
        const skuDtos = buscar(result, 'ae_item_sku_info_dtos');
        let skus = [];
        if (skuDtos) {
            skus = Array.isArray(skuDtos.ae_item_sku_info_d_t_o) ? skuDtos.ae_item_sku_info_d_t_o
                 : Array.isArray(skuDtos.ae_item_sku_info_dto) ? skuDtos.ae_item_sku_info_dto
                 : Array.isArray(skuDtos) ? skuDtos : [];
        }

        // 4) Precio: el menor entre variantes CON stock; si ninguna tiene, el menor global.
        //    Campos reales: offer_sale_price (con descuento) y sku_price (lista).
        const precioDe = s => {
            const p = parseFloat(s.target_sale_price ?? s.offer_sale_price ?? s.sku_price ?? s.sale_price);
            return Number.isNaN(p) ? 0 : p;
        };
        const stockDe = s => parseInt(s.sku_available_stock ?? s.total_available_quantity ?? s.available_quantity ?? 0, 10) || 0;
        const conStock = skus.filter(s => stockDe(s) > 0);
        const fuente = conStock.length ? conStock : skus;
        let precio = 0, moneda = 'MXN';
        for (const s of fuente) {
            const p = precioDe(s);
            if (p > 0 && (precio === 0 || p < precio)) {
                precio = p;
                moneda = s.target_sale_price_currency || s.currency_code || moneda;
            }
        }

        // 5) Stock total: suma de sku_available_stock de todas las variantes
        let stock = null;
        const cantidades = skus.map(s => stockDe(s)).filter(n => !Number.isNaN(n));
        if (cantidades.length) stock = cantidades.reduce((a, b) => a + b, 0);

        // 6) Último recurso para imágenes: las fotos de las variantes (sku_image)
        if (!imagenes.length) {
            for (const s of skus) {
                const props = s.ae_sku_property_dtos?.ae_sku_property_d_t_o
                           || s.ae_sku_property_dtos?.ae_sku_property_d_t_o_s || [];
                for (const pr of (Array.isArray(props) ? props : [])) {
                    if (pr.sku_image && !imagenes.includes(pr.sku_image)) imagenes.push(pr.sku_image);
                }
            }
        }

        // 7) Variantes legibles (color/talla + precio + stock + foto) para uso futuro
        const variantes = skus.map(s => {
            const props = s.ae_sku_property_dtos?.ae_sku_property_d_t_o || [];
            const atributos = (Array.isArray(props) ? props : [])
                .map(pr => `${pr.sku_property_name || ''}: ${pr.sku_property_value || pr.property_value_definition_name || ''}`.trim())
                .filter(Boolean);
            return {
                atributos,
                precio: precioDe(s),
                moneda: s.target_sale_price_currency || s.currency_code || 'MXN',
                stock: stockDe(s),
                imagen: (Array.isArray(props) ? props : [])[0]?.sku_image || ''
            };
        });

        // 8) Descripción (si viene; la API a veces la sirve aparte)
        const descripcion = base.detail || buscar(result, 'detail') || '';

        // 9) Guarda: si a pesar de todo no hay nada útil, error honesto
        if (!nombre && !skus.length && !imagenes.length) {
            return res.status(400).json({
                success: false,
                error: 'AliExpress respondió pero sin datos útiles (posible producto restringido o no autorizado).',
                raw: JSON.stringify(data).slice(0, 1500)
            });
        }
        if (!nombre) nombre = 'Producto AliExpress ' + productId;

        // 10) SAGA 4: precio de venta sugerido automático (margen + cashback configurados)
        await cargarConfigPrecios();
        const sugerido = calcularPrecioVenta({ costo: precio, margen: configPrecios.margenDefault, cashback: configPrecios.cashbackDefault });
        const tablaMargenes = tablaPreciosPorMargen({ costo: precio, cashback: configPrecios.cashbackDefault });

        res.json({
            success: true,
            data: { id: productId, nombre, precio, moneda, imagenes, descripcion, stock, variantes },
            preciosSugeridos: {
                margenUsado: configPrecios.margenDefault,
                cashbackUsado: configPrecios.cashbackDefault,
                descMayoreo6: configPrecios.descMayoreo6,
                precioUnitario: sugerido.precioFinal,
                precio6: sugerido.precio6,
                gananciaRealPorPieza: sugerido.gananciaRealPorPieza,
                tablaMargenes
            }
        });
    } catch (error) {
        console.error('❌ Error AliExpress:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

/* ============================================================
   ========== [AE-BUSCAR 2026-12-10] BUSCADOR ALIEXPRESS ==========
   Puerta para el pipeline del agente (mismo estilo que /admin-frontend-deploy):
   POST /admin-aliexpress-buscar    headers: x-clave: <clave del agente>
   body: { keyword, pageNum=1, pageSize=8 }
   Devuelve: { success, items:[{ id, nombre, costoUsd, envioUsd, metodo, img, url, ventas }] }
   - El costo y el envío vienen en USD con destino México (ship_to_country=MX).
   - El envío se calcula producto por producto con la API de fletes de AliExpress;
     si un producto no tiene flete calculable, envioUsd=null y el pipeline lo descarta.
   - [AEFIX 2026-12-11] Los métodos 'aliexpress.ds.product.search' y '.search.post'
     NO existen en AliExpress (el gateway respondía InvalidApiPath). Los reales
     para buscar por palabra clave son: aliexpress.affiliate.product.query
     (búsqueda por keywords) y aliexpress.ds.recommend.feed.get (feed DS, que
     también filtra por keywords). Se prueban en orden y se memoriza el primero
     que devuelva productos (AE_SEARCH_METODO_OK).
   ============================================================ */
const AE_SEARCH_METODOS = ['aliexpress.affiliate.product.query', 'aliexpress.ds.recommend.feed.get', 'aliexpress.affiliate.hotproduct.query'];
let AE_SEARCH_METODO_OK = '';
const AE_FLETE_METODOS = ['aliexpress.logistics.ds.freight.calculate', 'aliexpress.receiving.freight.calculate', 'aliexpress.logistics.buyer.freight.calculate'];
let AE_FLETE_METODO_OK = '';

/* [AEFIX] Cada método usa nombres de parámetros distintos.
   [AEFIX2 2026-12-11] El feed DS exige feed_name (doc oficial: "DS bestseller").
   Se puede cambiar con la variable ALIEXPRESS_FEED_NAME en Render. */
const AE_FEED_NAME = process.env.ALIEXPRESS_FEED_NAME || 'DS bestseller';

function aeParamsBusqueda(metodo, keyword, pageNum, pageSize) {
    if (metodo.indexOf('affiliate.') !== -1) {
        return { keywords: keyword, page_no: pageNum, page_size: pageSize,
                 ship_to_country: 'MX', target_currency: 'USD', target_language: 'en' };
    }
    return { feed_name: AE_FEED_NAME, keywords: keyword, country: 'MX',
             page_num: pageNum, page_no: pageNum, page_size: pageSize,
             ship_to_country: 'MX', target_currency: 'USD', target_language: 'en' };
}

/* [AEFIX] Localiza el nodo _response de la respuesta GOP sin importar el método */
function aeNodoRespuesta(data) {
    if (!data || typeof data !== 'object') return null;
    for (const k of Object.keys(data)) {
        if (/_response$/.test(k) && data[k] && typeof data[k] === 'object') return data[k];
    }
    return data;
}

function aeBuscarClave(obj, clave, prof = 0) {
    if (!obj || typeof obj !== 'object' || prof > 9) return undefined;
    if (obj[clave] !== undefined) return obj[clave];
    for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (v && typeof v === 'object') {
            const hallado = aeBuscarClave(v, clave, prof + 1);
            if (hallado !== undefined) return hallado;
        }
    }
    return undefined;
}

/* Localiza en cualquier profundidad el arreglo de items de una respuesta AE:
   los wrappers reales varían (products.product, result_list.item, item, p_0...).
   [AEFIX 2026-12-11] primero las claves conocidas y, si nada, un barrido genérico
   buscando cualquier arreglo de objetos. */
function aeBuscarArregloItems(obj, prof = 0) {
    if (!obj || typeof obj !== 'object' || prof > 9) return null;
    const claves = ['item', 'items', 'p_0', 'list', 'results', 'products', 'product', 'result_list'];
    for (const k of claves) {
        const v = obj[k];
        if (Array.isArray(v) && v.length && typeof v[0] === 'object') return v;
        if (v && typeof v === 'object') {
            const anidado = aeBuscarArregloItems(v, prof + 1);
            if (anidado) return anidado;
        }
    }
    for (const k of Object.keys(obj)) {
        if (claves.indexOf(k) !== -1) continue;
        const v = obj[k];
        if (Array.isArray(v) && v.length && v[0] && typeof v[0] === 'object') return v;
        if (v && typeof v === 'object') {
            const anidado = aeBuscarArregloItems(v, prof + 1);
            if (anidado) return anidado;
        }
    }
    return null;
}

function aeNumero(x) {
    if (x === undefined || x === null) return NaN;
    const n = parseFloat(String(x).replace(/[^\d.]/g, ''));
    return Number.isNaN(n) ? NaN : n;
}

async function aeFleteMX(productoId) {
    for (const metodo of (AE_FLETE_METODO_OK ? [AE_FLETE_METODO_OK] : AE_FLETE_METODOS)) {
        try {
            const d = await aeLlamar(metodo, {
                product_id: productoId,
                quantity: 1,
                ship_to_country: 'MX',
                currency_code: 'USD',
                language: 'en_US'
            });
            if (d.error_response) continue;
            /* escanea la respuesta buscando precios de opciones de envío:
               cada opción trae un nombre de servicio y un precio numérico */
            const opciones = [];
            const escanear = (o, prof = 0) => {
                if (!o || typeof o !== 'object' || prof > 9 || opciones.length > 40) return;
                if (Array.isArray(o)) { o.forEach(x => escanear(x, prof + 1)); return; }
                for (const k of Object.keys(o)) {
                    const v = o[k];
                    if (Array.isArray(v)) { v.forEach(x => escanear(x, prof + 1)); continue; }
                    if (v && typeof v === 'object') { escanear(v, prof + 1); continue; }
                    if (/logistic|freight|shipping|envio|amount|price|fee/i.test(k)) {
                        const n = aeNumero(v);
                        if (!Number.isNaN(n) && n > 0 && n < 200) opciones.push(n);
                    }
                }
            };
            escanear(d);
            if (opciones.length) {
                AE_FLETE_METODO_OK = metodo;
                return { envioUsd: Math.min(...opciones), metodo: metodo.split('.').pop() };
            }
        } catch (eF) { /* siguiente método */ }
    }
    /* [AEFIX 2026-12-11] Si ningún API de flete está disponible en la app, no se
       descarta el producto: la mayoría del catálogo trae envío incluido a México,
       así que se reporta envío 0 marcado 'sin-flete'. El pipeline lo acepta. */
    return { envioUsd: 0, metodo: 'sin-flete' };
}

/* [BUSCAR-VIVO 2026-12-11] Núcleo de búsqueda AE reutilizable: lo usa la ruta
   /admin-aliexpress-buscar (el pipeline) y la búsqueda EN VIVO del botón azul. */
async function aeBuscarInterno(keyword, pageNum, pageSize) {
    const metodos = AE_SEARCH_METODO_OK ? [AE_SEARCH_METODO_OK] : AE_SEARCH_METODOS;
    let itemsHallados = null, metodoUsado = '';
    let ultimoError = 'AliExpress no respondió', ultimoRaw = '';
    for (const metodo of metodos) {
        let data = null;
        try {
            data = await aeLlamar(metodo, aeParamsBusqueda(metodo, keyword, pageNum, pageSize));
        } catch (eL) {
            ultimoError = `AliExpress ${metodo}: ${eL.message}`;
            continue;
        }
        const r = aeNodoRespuesta(data);
        const er = (r && r.error_response) || (data && data.error_response) || null;
        if (er) {
            const txtErr = `${er.code || ''} ${er.msg || ''} ${er.sub_msg || ''}`;
            ultimoError = `AliExpress gateway: ${er.msg || 'error'} ${er.sub_msg || ''} (${er.code || '?'})`;
            ultimoRaw = JSON.stringify(data).slice(0, 1200);
            const esMetodoInvalido = /method|api name|api path|InvalidApiPath|InvalidMethod|invalid-parameter|missingparameter|mandatory|not supplied|not authorized|permission|isp\./i.test(txtErr);
            if (esMetodoInvalido) {
                console.warn(`⚠️ AE-BUSCAR: "${metodo}" no disponible aquí (${er.code || '?'}), pruebo el siguiente...`);
                continue;
            }
            break; /* error real distinto: lo reporto tal cual */
        }
        const items = aeBuscarArregloItems((r && r.result) || r) || [];
        if (items.length) {
            AE_SEARCH_METODO_OK = metodo; metodoUsado = metodo;
            itemsHallados = items;
            break;
        }
        ultimoError = `AliExpress respondió sin productos para "${keyword}" (vía ${metodo})`;
        ultimoRaw = data ? JSON.stringify(data).slice(0, 1200) : '';
    }
    if (!itemsHallados) {
        return { ok: false, error: ultimoError, raw: ultimoRaw, metodoUsado };
    }
    const salida = [];
    for (const it of itemsHallados.slice(0, pageSize)) {
        const id = String(it.productId ?? it.product_id ?? it.itemId ?? it.id ?? '');
        const nombre = String(it.productTitle ?? it.product_title ?? it.subject ?? it.title ?? '').trim();
        const costo = aeNumero(it.offer_sale_price ?? it.offerSalePrice ?? it.target_sale_price ?? it.targetSalePrice
            ?? it.sku_min_price ?? it.skuMinPrice ?? it.minPrice
            ?? (it.price && (it.price.offer_sale_price ?? it.price.min_amount ?? it.price.min_activity_amount))
            ?? it.price);
        const img = String(it.product_main_image_url || it.productMainImageUrl || it.image_url || it.imageUrl || it.main_image || '');
        const url = String(it.product_detail_url || it.productDetailUrl || it.detail_url || it.detailUrl || '');
        const ventas = parseInt(it.lastest_volume ?? it.latest_volume ?? it.latestVolume ?? it.sales_volume ?? 0, 10) || 0;
        if (!id || !nombre || Number.isNaN(costo) || !img) continue;
        const flete = await aeFleteMX(id);
        salida.push({
            id, nombre: nombre.slice(0, 90),
            costoUsd: Math.round(costo * 100) / 100,
            envioUsd: flete.envioUsd === null ? null : Math.round(flete.envioUsd * 100) / 100,
            metodo: flete.metodo, img, url, ventas
        });
    }
    return { ok: true, items: salida, metodoUsado };
}

app.post('/admin-aliexpress-buscar', verificarAdminOClave, async (req, res) => {
    if (!AE_KEY || !AE_SECRET) {
        return res.status(500).json({ success: false, error: 'Credenciales AliExpress no configuradas en el servidor' });
    }
    const token = await aeTokenFresco();
    if (!token) {
        return res.status(500).json({ success: false, error: 'No hay token de AliExpress. Autoriza la app y canjea el code primero.' });
    }
    const keyword = String((req.body && req.body.keyword) || '').trim();
    if (!keyword) return res.status(400).json({ success: false, error: 'Falta keyword' });
    const pageNum = Math.max(1, parseInt((req.body && req.body.pageNum)) || 1);
    const pageSize = Math.min(10, Math.max(1, parseInt((req.body && req.body.pageSize)) || 8));
    try {
        const r = await aeBuscarInterno(keyword, pageNum, pageSize);
        if (!r.ok) {
            return res.status(400).json({ success: false, error: r.error, metodoUsado: r.metodoUsado, raw: r.raw });
        }
        res.json({ success: true, items: r.items, metodoUsado: r.metodoUsado, keyword });
    } catch (error) {
        console.error('❌ AE-BUSCAR:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

/* ========== [BUSCAR-VIVO 2026-12-11] BÚSQUEDA EN VIVO DEL BOTÓN AZUL ==========
   POST /admin-buscar-vivo  body: { fuente: cat1|cat2|todos, keyword?, max? }
   Cuando Alberto da clic en «Buscar nuevos productos», el panel pide esto y le
   pinta al INSTANTE una muestra real de lo que hay en el catálogo elegido.
   SOLO LECTURA: no escribe nada en Firestore. La lista completa de 100 la sigue
   preparando el pipeline y llega sola al panel con su WhatsApp.
   El costo y el precio sugerido usan la misma regla de siempre (dólar mínimo $20,
   margen y cashback configurados). */
const VIVO_KEYWORDS_DEFECTO = ['smart watch', 'wireless earbuds', 'women dress', 'phone case'];

async function cjBuscarVivo(keyword, max) {
    const token = await getCJToken();
    const url = `${CJ_API_URL}/product/list?productName=${encodeURIComponent(keyword)}&pageNum=1&pageSize=${max}&sort=orderBySalesHigh`;
    const r = await fetch(url, { headers: { 'CJ-Access-Token': token } });
    const q = await r.json();
    const out = [];
    for (const p of ((q && q.data && q.data.list) || [])) {
        const pid = String((p && p.pid) || '');
        const costo = aeNumero(p && p.sellPrice);
        const nombre = String((p && p.productNameEn) || '').trim();
        const img = String((p && p.productImage) || '');
        if (!pid || !nombre || !img || Number.isNaN(costo) || costo <= 0) continue;
        out.push({
            pid, nombre: nombre.slice(0, 90), costoUsd: Math.round(costo * 100) / 100,
            envioUsd: null, metodo: 'cat1', img, url: '', ventas: 0
        });
    }
    return out;
}

app.post('/admin-buscar-vivo', verificarAdminOClave, async (req, res) => {
    try {
        const fuente = String((req.body && req.body.fuente) || 'todos');
        const keyword = String((req.body && req.body.keyword) || '').trim();
        const max = Math.min(10, Math.max(4, parseInt((req.body && req.body.max)) || 6));
        const items = [];
        const pedirCat1 = fuente === 'cat1' || fuente === 'todos';
        const pedirCat2 = fuente === 'cat2' || fuente === 'todos';
        if (pedirCat1) {
            const kw1 = keyword || VIVO_KEYWORDS_DEFECTO[new Date().getDate() % VIVO_KEYWORDS_DEFECTO.length];
            try {
                const its = await cjBuscarVivo(kw1, max);
                if (its.length) its.forEach(x => { x.prov = 'cat1'; items.push(x); });
                else items.push({ prov: 'cat1', error: 'sin resultados ahora para "' + kw1.slice(0, 30) + '"' });
            } catch (eCj) {
                items.push({ prov: 'cat1', error: String(eCj.message || eCj).slice(0, 120) });
            }
        }
        if (pedirCat2) {
            const kw2 = keyword || VIVO_KEYWORDS_DEFECTO[(new Date().getDate() + 1) % VIVO_KEYWORDS_DEFECTO.length];
            if (!AE_KEY || !AE_SECRET) {
                items.push({ prov: 'cat2', error: 'conector B sin configurar en el servidor' });
            } else {
                try {
                    const tok2 = await aeTokenFresco();
                    if (!tok2) items.push({ prov: 'cat2', error: 'sin token de autorización del catálogo B' });
                    else {
                        const rAE = await aeBuscarInterno(kw2, 1, max);
                        if (rAE.ok && rAE.items.length) rAE.items.forEach(x => { x.prov = 'cat2'; items.push(x); });
                        else items.push({ prov: 'cat2', error: String(rAE.error || 'sin resultados').slice(0, 120) });
                    }
                } catch (eAe) {
                    items.push({ prov: 'cat2', error: String(eAe.message || eAe).slice(0, 120) });
                }
            }
        }
        /* precio sugerido con la misma regla de siempre (envío incluido dentro) */
        try {
            await cargarConfigPrecios();
            for (const x of items) {
                if (typeof x.costoUsd !== 'number' || x.costoUsd <= 0) continue;
                const s = calcularPrecioVenta({
                    costo: x.costoUsd,
                    envio: (typeof x.envioUsd === 'number' && x.envioUsd > 0) ? x.envioUsd : 0,
                    margen: configPrecios.margenDefault,
                    cashback: configPrecios.cashbackDefault
                });
                x.precioSugerido = s.precioFinal;
            }
        } catch (_eP) { /* sin precios sugeridos si la config falla */ }
        res.json({ success: true, items, fuente });
    } catch (e) {
        console.error('❌ BUSCAR-VIVO:', e.message);
        res.status(500).json({ success: false, error: String(e.message || e).slice(0, 200) });
    }
});

/* ========== [OCULTAR-PROV 2026-12-10] LISTA DEL LOTE PRIVADA + MIGRACIÓN ========== */
/* La lista de productos por publicar YA NO viaja dentro de la página (antes iba
   embebida en el HTML y cualquiera podía ver los costos). Ahora vive en Firestore
   config/lote_actual y el panel la carga SOLO con la sesión de admin. */
const PROV_NOMBRES_REALES = { cat1: 'CJ', cat2: 'AliExpress' };

function separarLotePorProv(lista) {
    const porProv = { cat1: [], cat2: [] };
    for (const it of (lista || [])) {
        const x = Object.assign({}, it);
        if (x.sku_cj !== undefined) { x.ref = x.sku_cj; delete x.sku_cj; }
        porProv[String(x.pid || '').indexOf('AE') === 0 ? 'cat2' : 'cat1'].push(x);
    }
    return porProv;
}

app.get('/api/admin/lote-actual', verificarAdmin, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const d = await firestore.collection('config').doc('lote_actual').get();
        const v = d.exists ? (d.data() || {}) : {};
        const lista = Array.isArray(v.lista) ? v.lista : [];
        res.json({
            success: true,
            numero: parseInt(v.numero, 10) || 0,
            fuente: String(v.fuente || 'todos'),
            fecha: String(v.fecha || ''),
            porProv: separarLotePorProv(lista),
            nombres: PROV_NOMBRES_REALES
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* el CLI del agente deja aquí la lista preparada (con x-clave); NO publica nada */
app.post('/api/admin/lote-actual', verificarAdminOClave, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const b = req.body || {};
        const lista = Array.isArray(b.lista) ? b.lista : [];
        if (!lista.length) return res.status(400).json({ success: false, error: 'lista vacía' });
        await firestore.collection('config').doc('lote_actual').set({
            numero: parseInt(b.numero, 10) || 0,
            fuente: String(b.fuente || 'todos').slice(0, 20),
            fecha: new Date().toISOString(),
            lista
        });
        res.json({ success: true, numero: parseInt(b.numero, 10) || 0, productos: lista.length });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* contador de documentos privados (para el ciclo de lotes del agente) */
app.get('/api/admin/priv-count', verificarAdminOClave, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const snap = await firestore.collection('productos_priv').select('cjPid').get();
        res.json({ success: true, total: snap.size });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ids (pid) de los productos ya en la tienda, para que el agente NO busque duplicados */
app.get('/api/admin/priv-pids', verificarAdminOClave, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const pids = [];
        const snap = await firestore.collection('productos_priv').select('cjPid').get();
        snap.forEach(d => { const v = d.data() || {}; if (v.cjPid) pids.push(String(v.cjPid)); });
        res.json({ success: true, total: pids.length, pids });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* Migración idempotente: mueve los campos del proveedor de los docs públicos a
   productos_priv, deja proveedor='Bonü' y un refHash para el anti-duplicado.
   El panel la llama solo tras publicar un lote; el CLI/agente la corre completa. */
app.post('/api/admin/ocultar-interno', async (req, res) => {
    const claveOk = (req.get('x-clave') === 'AGB-74K2-9013');
    const adminOk = await esAdminReq(req);
    if (!claveOk && !adminOk) return res.status(403).json({ success: false, error: 'No autorizado' });
    if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    const soloIds = Array.isArray((req.body || {}).soloIds) ? (req.body || {}).soloIds.map(x => String(x).slice(0, 60)) : null;
    try {
        let docsTrabajar = [];
        if (soloIds && soloIds.length) {
            /* [FIX-IN-27-12-10] 'in' acepta máx 30 claves: por bloques de 30 */
            for (let i = 0; i < soloIds.length; i += 30) {
                const bloque = soloIds.slice(i, i + 30);
                const s2 = await firestore.collection('productos').where(firestore.FieldValue.documentId(), 'in', bloque).get();
                s2.forEach(d => docsTrabajar.push(d));
            }
        } else {
            /* barrido completo por bloques hasta 450 documentos sucios */
            let last = null;
            while (docsTrabajar.length < 450) {
                let q = firestore.collection('productos').orderBy(firestore.FieldValue.documentId()).limit(300);
                if (last) q = q.startAfter(last);
                const s2 = await q.get();
                if (s2.empty) break;
                s2.forEach(d => {
                    const v = d.data() || {};
                    const tiene = CAMPOS_PROV_PRIV.some(k => v[k] !== undefined) || (v.proveedor && v.proveedor !== 'Bonü');
                    if (tiene) docsTrabajar.push(d);
                });
                last = s2.docs[s2.docs.length - 1];
                if (s2.size < 300) break;
            }
        }
        let procesados = 0;
        let batch = firestore.batch();
        let enBatch = 0;
        const commitSiToca = async () => { if (enBatch) { const b = batch; batch = firestore.batch(); enBatch = 0; await b.commit(); } };
        for (const d of docsTrabajar) {
            const v = d.data() || {};
            const priv = {};
            let hayPriv = false;
            for (const k of CAMPOS_PROV_PRIV) {
                if (v[k] !== undefined) { priv[k] = v[k]; hayPriv = true; }
            }
            if (v.nombre) priv.nombrePriv = String(v.nombre).slice(0, 90);
            if (v.sku) priv.skuPub = String(v.sku).slice(0, 40);
            const refSrc = (v.cjPid || priv.cjPid || '') || (v.sku ? 'SKU' + v.sku : d.id);
            const upd = { proveedor: 'Bonü', refHash: hashRefPid(refSrc) };
            for (const k of CAMPOS_PROV_PRIV) upd[k] = firestore.FieldValue.delete();
            batch.set(firestore.collection('productos_priv').doc(d.id), priv, { merge: true });
            batch.set(firestore.collection('productos').doc(d.id), upd, { merge: true });
            enBatch++; procesados++;
            if (enBatch >= 450) await commitSiToca();
        }
        await commitSiToca();
        invalidarCacheProductos();
        res.json({ success: true, procesados, escaneados: docsTrabajar.length });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ============================================================
   ========== SAGA 4 · RUTAS DE PRECIOS AUTOMÁTICOS ============
   ============================================================ */

// Configuración de precios (margen por defecto, cashback por defecto, desc. mayoreo)
app.get('/api/admin/precios/config', verificarAdmin, async (req, res) => {
    await cargarConfigPrecios();
    res.json({
        success: true,
        config: { ...configPrecios },
        listaMargenes: LISTA_MARGENES,
        listaCashback: LISTA_CASHBACK,
        reglas: {
            cashbackBase: CASHBACK_BASE,
            umbral10: UMBRAL_CASHBACK_10,
            piezasMin10: QTY_MIN_CASHBACK_10,
            umbral15: UMBRAL_CASHBACK_15,
            maxProducto: CASHBACK_MAX_PRODUCTO
        }
    });
});

app.put('/api/admin/precios/config', verificarAdmin, async (req, res) => {
    if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    const { margenDefault, cashbackDefault, descMayoreo6 } = req.body || {};
    await cargarConfigPrecios();
    if (margenDefault !== undefined && !LISTA_MARGENES.includes(Number(margenDefault)))
        return res.status(400).json({ success: false, error: `margenDefault debe ser uno de: ${LISTA_MARGENES.join(', ')}` });
    if (cashbackDefault !== undefined && !LISTA_CASHBACK.includes(Number(cashbackDefault)))
        return res.status(400).json({ success: false, error: `cashbackDefault debe ser uno de: ${LISTA_CASHBACK.join(', ')}` });
    if (descMayoreo6 !== undefined) {
        const d = Number(descMayoreo6);
        if (!Number.isFinite(d) || d < 0 || d > 50) return res.status(400).json({ success: false, error: 'descMayoreo6 debe estar entre 0 y 50' });
    }
    const nueva = {
        margenDefault: margenDefault !== undefined ? Number(margenDefault) : configPrecios.margenDefault,
        cashbackDefault: cashbackDefault !== undefined ? Number(cashbackDefault) : configPrecios.cashbackDefault,
        descMayoreo6: descMayoreo6 !== undefined ? Number(descMayoreo6) : configPrecios.descMayoreo6
    };
    try {
        await firestore.collection('config').doc('precios').set(nueva, { merge: true });
        configPrecios = nueva;
        console.log(`💰 Config de precios actualizada: margen ${nueva.margenDefault}% · cashback ${nueva.cashbackDefault}% · mayoreo ${nueva.descMayoreo6}%`);
        res.json({ success: true, config: nueva });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// Calculadora: costo + margen + cashback → precio de venta sugerido (con tabla comparativa)
app.post('/api/admin/precios/calcular', verificarAdmin, async (req, res) => {
    await cargarConfigPrecios();
    const { costo, envio = 0, margen, cashback, descMayoreo6, conTabla = true } = req.body || {};
    const c = parseFloat(costo);
    if (!Number.isFinite(c) || c <= 0) return res.status(400).json({ success: false, error: 'Envía "costo" mayor a 0' });
    const resultado = calcularPrecioVenta({
        costo: c,
        envio: parseFloat(envio) || 0,
        margen: margen !== undefined ? margen : configPrecios.margenDefault,
        cashback: cashback !== undefined ? cashback : configPrecios.cashbackDefault,
        descMayoreo6: descMayoreo6 !== undefined ? descMayoreo6 : null
    });
    res.json({
        success: true,
        calculo: resultado,
        tabla: conTabla ? tablaPreciosPorMargen({ costo: c, envio: parseFloat(envio) || 0, cashback: resultado.cashback, descMayoreo6: resultado.descMayoreo6 }) : undefined
    });
});

// Recálculo masivo: aplica el margen a los precios de venta de productos existentes
// (usa el campo precioProveedor de cada producto como costo)
app.post('/api/admin/precios/aplicar-masivo', verificarAdmin, async (req, res) => {
    if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
    const { ids, margen, cashback, descMayoreo6 } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ success: false, error: 'Envía "ids": [lista de ids de productos]' });
    await cargarConfigPrecios();
    const m = margen !== undefined ? Number(margen) : configPrecios.margenDefault;
    if (!LISTA_MARGENES.includes(m)) return res.status(400).json({ success: false, error: `margen debe ser uno de: ${LISTA_MARGENES.join(', ')}` });
    const cb = cashback !== undefined ? Number(cashback) : configPrecios.cashbackDefault;
    if (!LISTA_CASHBACK.includes(cb)) return res.status(400).json({ success: false, error: `cashback debe ser uno de: ${LISTA_CASHBACK.join(', ')}` });
    const resultados = [];
    for (const id of ids.slice(0, 200)) {
        try {
            const ref = firestore.collection('productos').doc(String(id));
            const docProd = await ref.get();
            if (!docProd.exists) { resultados.push({ id, ok: false, error: 'No existe' }); continue; }
            const prod = docProd.data();
            const costo = parseFloat(prod.precioProveedor);
            if (!Number.isFinite(costo) || costo <= 0) { resultados.push({ id, ok: false, error: 'Sin precioProveedor válido' }); continue; }
            const r = calcularPrecioVenta({ costo, margen: m, cashback: cb, descMayoreo6: descMayoreo6 !== undefined ? descMayoreo6 : null });
            await ref.update({
                precioFinal: r.precioFinal,
                precio6: r.precio6,
                margen: m,
                cashbackPromo: cb,
                precioCalculado: true,
                fechaRecalculo: new Date().toISOString()
            });
            resultados.push({ id, ok: true, costo, precioFinal: r.precioFinal, precio6: r.precio6, gananciaRealPorPieza: r.gananciaRealPorPieza });
        } catch (e) {
            resultados.push({ id, ok: false, error: e.message });
        }
    }
    const ok = resultados.filter(r => r.ok).length;
    console.log(`💰 Recálculo masivo: ${ok}/${resultados.length} productos (margen ${m}% · cashback ${cb}%)`);
    try {
        await firestore.collection('auditoria').add({
            fecha: new Date().toISOString(),
            admin: req.user?.email || 'Sistema',
            accion: 'Recálculo de precios',
            detalle: `Margen ${m}% · cashback ${cb}% · ${ok} productos actualizados`,
            ip: req.ip
        });
    } catch (_) { /* la auditoría no debe romper la respuesta */ }
    invalidarCacheProductos();
    res.json({ success: true, margen: m, cashback: cb, actualizados: ok, fallidos: resultados.length - ok, resultados });
});

/* ========== EMAIL DE CAMPAÑAS (consumido por el panel admin del frontend) ========== */
// FIX: este endpoint no existía y el botón "enviar campaña" del frontend siempre fallaba con 404.
app.post('/api/admin/send-email', verificarAdmin, async (req, res) => {
    const { to, subject, body, imageUrl } = req.body || {};
    if (!to || !subject || !body) {
        return res.status(400).json({ success: false, error: 'Faltan to, subject o body' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to))) {
        return res.status(400).json({ success: false, error: 'Email destinatario inválido' });
    }
    if (!emailTransporter) {
        return res.status(500).json({ success: false, error: 'Email no configurado en el servidor (EMAIL_USER / EMAIL_PASS)' });
    }
    const imgHtml = imageUrl
        ? `<img src="${String(imageUrl).replace(/"/g, '&quot;')}" alt="Bonü" style="max-width:100%;border-radius:12px;display:block;margin:0 auto 16px;">`
        : '';
    const html = `<!DOCTYPE html><html lang="es"><body style="margin:0;padding:0;background:#f3f4f6;font-family:Arial,sans-serif;">
        <div style="max-width:600px;margin:0 auto;padding:24px;background:#ffffff;border-radius:16px;">
            <div style="text-align:center;padding-bottom:16px;border-bottom:2px solid #facc15;">
                <span style="font-size:28px;font-weight:800;color:#0a0a0a;">Bon<span style="color:#facc15;">ü</span></span>
                <div style="font-size:12px;color:#6b7280;">Global Marketplace</div>
            </div>
            ${imgHtml}
            <div style="font-size:15px;color:#111827;line-height:1.6;">${String(body)}</div>
            <div style="margin-top:24px;padding-top:16px;border-top:1px solid #e5e7eb;font-size:11px;color:#6b7280;text-align:center;">
                📧 bonu.marketplace@gmail.com &nbsp;|&nbsp; 📞 322 270 0732 &nbsp;|&nbsp; RFC: CAGJ791031159<br>
                © 2007-${new Date().getFullYear()} Bonü - Todos los derechos reservados
            </div>
        </div></body></html>`;
    try {
        await Promise.race([
            emailTransporter.sendMail({
                from: `"Bonü Marketplace" <${process.env.EMAIL_USER}>`,
                to: String(to),
                subject: String(subject).slice(0, 200),
                html
            }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Email timeout')), 15000))
        ]);
        console.log(`📧 Campaña/envío admin enviado a ${to}`);
        res.json({ success: true, message: 'Correo enviado a ' + to });
    } catch (e) {
        console.error('❌ Error send-email:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ========== WEBSOCKET ========== */
const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        origin: allowedOrigins,
        methods: ['GET', 'POST'],
        credentials: true
    },
    transports: ['websocket', 'polling']
});

io.use(async (socket, next) => {
    const token = socket.handshake.auth.token;
    
    if (!token) {
        return next(new Error('Token requerido'));
    }
    
    try {
        const decoded = await admin.auth().verifyIdToken(token);
        socket.userId = decoded.uid;
        socket.email = decoded.email;
        
        let esAdmin = decoded.admin === true;
        if (!esAdmin && firestore) {
            const adminDoc = await firestore.collection('admins').doc(decoded.uid).get();
            esAdmin = adminDoc.exists;
        }
        
        socket.isAdmin = esAdmin;
        next();
    } catch (error) {
        console.error('❌ Error en autenticación WebSocket:', error.message);
        next(new Error('Token inválido'));
    }
});

io.on('connection', (socket) => {
    console.log(`🔌 Cliente conectado: ${socket.id} - ${socket.email || 'anonimo'}`);
    
    if (socket.isAdmin) {
        socket.join('admin-room');
        console.log(`👑 Admin ${socket.email} unido a admin-room`);
    }
    
    if (socket.userId) {
        socket.join(`user-${socket.userId}`);
    }
    
    socket.on('ping', () => {
        socket.emit('pong', { timestamp: Date.now() });
    });
    
    socket.on('disconnect', () => {
        console.log(`🔌 Cliente desconectado: ${socket.id}`);
    });
});

function emitNewOrder(orderData) {
    io.to('admin-room').emit('new-order', {
        orderId: orderData.id || orderData.orderId,
        customer: orderData.usuario || orderData.customerName || 'Cliente',
        total: orderData.total || 0,
        timestamp: new Date().toISOString()
    });
    console.log(`📦 Notificación de nueva orden enviada: ${orderData.id || orderData.orderId}`);
}

function emitPaymentFailed(orderData) {
    io.to('admin-room').emit('payment-failed', {
        orderId: orderData.id || orderData.orderId,
        customer: orderData.usuario || orderData.customerName || 'Cliente',
        amount: orderData.total || 0,
        timestamp: new Date().toISOString()
    });
    console.log(`⚠️ Notificación de pago fallido enviada: ${orderData.id || orderData.orderId}`);
}

function emitLowStock(productData) {
    io.to('admin-room').emit('low-stock-alert', {
        productId: productData.id,
        productName: productData.nombre,
        currentStock: productData.stock || 0,
        threshold: 5,
        timestamp: new Date().toISOString()
    });
    console.log(`⚠️ Alerta de stock bajo enviada: ${productData.nombre}`);
}

function emitNewVendor(vendorData) {
    io.to('admin-room').emit('new-vendor', {
        vendorId: vendorData.id,
        name: vendorData.nombre,
        email: vendorData.email,
        timestamp: new Date().toISOString()
    });
    console.log(`📢 Notificación de nuevo vendedor: ${vendorData.nombre}`);
}

/* ============================================================
   [FIX-SUBIR 2026-11-15] Alojamiento de archivos bonü
   ImgBB baneó la key del sitio (error 103 "forbidden"), por eso
   no se podían subir productos. Ahora el backend recibe el archivo
   (base64 JSON) y lo aloja en catbox.moe; si catbox falla, intenta
   pixhost.to. URL permanente, sin cuentas nuevas.
   ============================================================ */

const IMG_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const IMG_TIMEOUT = 50000; // Render puede despertar frío; margen generoso

function imgMultipart(buf, nombre, mime, campo) {
    const boundary = '----bonuimg' + Date.now() + Math.floor(Math.random() * 1e6);
    const nombreLimpio = String(nombre || 'archivo').replace(/[\r\n"]/g, '') || 'archivo';
    const pre = Buffer.from(
        '--' + boundary + '\r\n' +
        'Content-Disposition: form-data; name="reqtype"\r\n\r\nfileupload\r\n' +
        '--' + boundary + '\r\n' +
        'Content-Disposition: form-data; name="' + campo + '"; filename="' + nombreLimpio + '"\r\n' +
        'Content-Type: ' + (mime || 'application/octet-stream') + '\r\n\r\n'
    );
    const post = Buffer.from('\r\n--' + boundary + '--\r\n');
    return {
        body: Buffer.concat([pre, buf, post]),
        contentType: 'multipart/form-data; boundary=' + boundary
    };
}

async function imgFetchConTimeout(url, opciones) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMG_TIMEOUT);
    try {
        return await fetch(url, { ...opciones, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

// catbox.moe: devuelve texto plano con la URL directa (https://files.catbox.moe/xxxxx.ext)
async function imgSubirCatbox(buf, nombre, mime) {
    const { body, contentType } = imgMultipart(buf, nombre, mime, 'fileToUpload');
    const r = await imgFetchConTimeout('https://catbox.moe/user/api.php', {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body
    });
    const texto = (await r.text()).trim();
    if (!r.ok || !/^https:\/\/files\.catbox\.moe\//.test(texto)) {
        throw new Error('catbox HTTP ' + r.status + ': ' + texto.slice(0, 120));
    }
    return { url: texto, host: 'catbox.moe' };
}

// pixhost.to: respuesta JSON { show_url, th_url } -> URL directa derivada
async function imgSubirPixhost(buf, nombre, mime) {
    const { body, contentType } = imgMultipart(buf, nombre, mime, 'img');
    const r = await imgFetchConTimeout('https://api.pixhost.to/images', {
        method: 'POST',
        headers: { 'Content-Type': contentType, 'Accept': 'application/json', 'User-Agent': 'bonu-uploader/1.0' },
        body
    });
    const texto = (await r.text()).trim();
    if (!r.ok) throw new Error('pixhost HTTP ' + r.status + ': ' + texto.slice(0, 120));
    let d;
    try { d = JSON.parse(texto); } catch (_) { throw new Error('pixhost: respuesta no JSON'); }
    const m = String(d.th_url || d.show_url || '').match(/https:\/\/t(\d+)\.pixhost\.to\/thumbs\/(.+)$/);
    if (!m) throw new Error('pixhost: no pude derivar la URL directa');
    return { url: 'https://img' + m[1] + '.pixhost.to/images/' + m[2], host: 'pixhost.to' };
}

// ImgBB con key NUEVA por variable de entorno (la key vieja del sitio está baneada).
// Si Alberto alguna vez quiere usar ImgBB de nuevo: crea la key y la pone como
// variable de entorno IMGBB_KEY en Render (opcional).
async function imgSubirImgbbEnv(buf, nombre, mime) {
    const key = process.env.IMGBB_KEY;
    if (!key) throw new Error('imgbb: sin IMGBB_KEY configurada');
    const r = await imgFetchConTimeout('https://api.imgbb.com/1/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            key,
            image: buf.toString('base64'),
            name: String(nombre || 'archivo').replace(/\.[^.]+$/, '')
        }).toString()
    });
    const texto = (await r.text()).trim();
    if (!r.ok) throw new Error('imgbb HTTP ' + r.status + ': ' + texto.slice(0, 120));
    let d;
    try { d = JSON.parse(texto); } catch (_) { throw new Error('imgbb: respuesta no JSON'); }
    if (!d.success || !d.data || !d.data.url) throw new Error('imgbb: sin URL en respuesta');
    return { url: d.data.url, host: 'imgbb.com' };
}

/* ========== [IMG-PROPIAS 2026-12-05] IMÁGENES EN EL PROPIO BACKEND ==========
   PROBLEMA QUE ATACAMOS: catbox.moe y pixhost.to (los hosts gratis que se
   usaban para las fotos de productos propios) están BLOQUEADOS por muchos
   filtros de internet/ISP (sobre todo en México). Cuando el navegador no puede
   cargar la foto, el panel/store pintaba una imagen ALEATORIA de picsum.photos
   → "me aparece una imagen totalmente diferente".
   SOLUCIÓN: alojar las imágenes AQUÍ MISMO (colección imagenes_web en Firestore
   y servidero /img-db/…) en el dominio bonu-backend.onrender.com, que ya
   funciona para todos (pagos, og:image, API). Sin dependencias nuevas.
   Límite: 640 KB por archivo (el panel comprime antes de subir; lo más grande
   se va de plan B a catbox/pixhost como antes). */
const IMG_FIRESTORE_MAX = 640 * 1024;
const AGENTE_CLAVE_IMG = process.env.AGENTE_CLAVE || 'AGB-74K2-9013';

/* Igual que verificarAdmin, pero acepta además la clave del agente (header
   x-clave o ?clave=…), para poder probar/operar la puerta desde el agente. */
function verificarAdminOClave(req, res, next) {
    const clave = String(req.headers['x-clave'] || req.query.clave || '');
    if (clave && clave === AGENTE_CLAVE_IMG) {
        req.user = { uid: 'agente-bonu', email: 'agente@bonu.com', admin: true };
        return next();
    }
    return verificarAdmin(req, res, next);
}

async function imgSubirFirestore(buf, nombre, mime) {
    if (!firestore) throw new Error('Firestore no disponible');
    if (buf.length > IMG_FIRESTORE_MAX) {
        throw new Error('el archivo supera 640KB para alojamiento propio (' + buf.length + ' bytes)');
    }
    const id = 'img' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
    await firestore.collection('imagenes_web').doc(id).set({
        mime: /^(image\/|application\/pdf)/.test(String(mime || '')) ? mime : 'application/octet-stream',
        nombre: String(nombre || 'archivo').slice(0, 120),
        bytes: buf.length,
        b64: buf.toString('base64'),
        creado: new Date().toISOString()
    });
    return { url: 'https://bonu-backend.onrender.com/img-db/' + id + '.jpg', host: 'bonu-backend (propio)' };
}

const _imgDbCache = new Map(); /* id -> { buf, mime, ts } */
app.get('/img-db/:archivo', async (req, res) => {
    const id = String(req.params.archivo || '').replace(/\.[a-z0-9]+$/i, '').toLowerCase().substring(0, 60);
    if (!/^img[0-9a-z]{4,30}$/.test(id)) {
        return res.status(400).json({ success: false, error: 'id inválido' });
    }
    try {
        const c = _imgDbCache.get(id);
        if (c && (Date.now() - c.ts) < 24 * 3600 * 1000) {
            res.set('Content-Type', c.mime);
            res.set('Cache-Control', 'public, max-age=604800, immutable');
            return res.send(c.buf);
        }
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const doc = await firestore.collection('imagenes_web').doc(id).get();
        if (!doc.exists) return res.status(404).json({ success: false, error: 'imagen no encontrada' });
        const d = doc.data() || {};
        const buf = Buffer.from(String(d.b64 || ''), 'base64');
        if (!buf.length) return res.status(404).json({ success: false, error: 'imagen vacía' });
        if (_imgDbCache.size > 80) _imgDbCache.delete(_imgDbCache.keys().next().value);
        _imgDbCache.set(id, { buf, mime: d.mime || 'image/jpeg', ts: Date.now() });
        res.set('Content-Type', d.mime || 'image/jpeg');
        res.set('Cache-Control', 'public, max-age=604800, immutable');
        return res.send(buf);
    } catch (e) {
        console.error('❌ img-db ' + id + ':', e.message);
        return res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/img/subir', verificarAdminOClave, async (req, res) => {
    try {
        const { nombre, tipo, dataB64 } = req.body || {};
        if (!dataB64 || typeof dataB64 !== 'string') {
            return res.status(400).json({ success: false, error: 'Falta el archivo (dataB64)' });
        }
        const buf = Buffer.from(dataB64, 'base64');
        if (!buf.length) {
            return res.status(400).json({ success: false, error: 'Archivo vacío' });
        }
        if (buf.length > IMG_MAX_BYTES) {
            return res.status(413).json({ success: false, error: 'El archivo supera 10 MB' });
        }
        const mime = /^(image\/|application\/pdf)/.test(String(tipo || '')) ? tipo : 'application/octet-stream';
        let resultado = null;
        const errores = [];
        /* [IMG-PROPIAS 2026-12-05] PRIORIDAD 1 = alojamiento PROPIO (dominio que
           todos ven). Plan B: catbox → pixhost → imgbb como antes. */
        try {
            resultado = await imgSubirFirestore(buf, nombre, mime);
        } catch (e0) {
            errores.push('propio: ' + e0.message);
            console.error('⚠️ alojamiento propio falló:', e0.message);
        }
        if (!resultado) try {
            resultado = await imgSubirCatbox(buf, nombre, mime);
        } catch (e1) {
            errores.push(e1.message);
            console.error('⚠️ catbox falló:', e1.message);
        }
        if (!resultado) try {
            resultado = await imgSubirPixhost(buf, nombre, mime);
        } catch (e2) {
            errores.push(e2.message);
            console.error('⚠️ pixhost falló:', e2.message);
        }
        if (!resultado) try {
            resultado = await imgSubirImgbbEnv(buf, nombre, mime);
        } catch (e3) {
            errores.push(e3.message);
            console.error('⚠️ imgbb (env) falló:', e3.message);
        }
        if (!resultado) {
            return res.status(502).json({
                success: false,
                error: 'No se pudo alojar el archivo en ningún host (' + errores.join(' | ') + ')'
            });
        }
        console.log('🖼️ Archivo alojado en ' + resultado.host + ': ' + resultado.url.slice(0, 90));
        res.json({ success: true, url: resultado.url, host: resultado.host });
    } catch (e) {
        console.error('❌ /api/img/subir:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ========== [IMG-PROPIAS 2026-12-05] MIGRACIÓN DE IMÁGENES EN HOSTS BLOQUEADOS ==========
   Busca en `productos` y `config` cualquier imagen alojada en catbox/pixhost/ibb,
   la descarga, la vuelve a alojar AQUÍ MISMO (/img-db/…) y actualiza el documento.
   Uso con la clave del agente:
     GET /admin-migrar-imagenes?clave=AGB-74K2-9013          → migra (tope 40 imágenes)
     GET /admin-migrar-imagenes?clave=AGB-74K2-9013&seco=1   → solo informe, sin escribir
     GET /admin-migrar-imagenes?clave=AGB-74K2-9013&max=80   → sube el tope de imágenes
*/
const IMG_HOSTS_MALOS = /files\.catbox\.moe|pixhost\.to|i\.ibb\.co/i;
const IMG_MIGRA_LIMITE_DOCS = 60;

async function imgDescargar(url) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 25000);
    try {
        const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 bonu-migracion/1.0' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const mime = String(r.headers.get('content-type') || '').split(';')[0].trim();
        const buf = Buffer.from(await r.arrayBuffer());
        if (!buf.length) throw new Error('vacía');
        return { buf, mime: /^(image\/|application\/pdf)/.test(mime) ? mime : 'application/octet-stream' };
    } finally { clearTimeout(t); }
}

async function imgAchicarPorUrl(urlOriginal, ancho, calidad) {
    const destino = 'https://wsrv.nl/?url=' + encodeURIComponent(urlOriginal) + '&w=' + ancho + '&output=jpg&q=' + calidad;
    const r = await imgDescargar(destino);
    r.mime = 'image/jpeg';
    return r;
}

function imgCosecharUrls(valor, bolsa) {
    if (typeof valor === 'string') {
        if (IMG_HOSTS_MALOS.test(valor)) bolsa.add(valor);
        return;
    }
    if (Array.isArray(valor)) { valor.forEach(v => imgCosecharUrls(v, bolsa)); return; }
    if (valor && typeof valor === 'object') { Object.values(valor).forEach(v => imgCosecharUrls(v, bolsa)); }
}

function imgRecorrerYRemplazar(valor, mapa) {
    if (typeof valor === 'string') {
        return (IMG_HOSTS_MALOS.test(valor) && mapa.has(valor)) ? mapa.get(valor) : valor;
    }
    if (Array.isArray(valor)) {
        let cambio = false;
        const nuevo = valor.map(v => {
            const r = imgRecorrerYRemplazar(v, mapa);
            if (r !== v) cambio = true;
            return r;
        });
        return cambio ? nuevo : valor;
    }
    if (valor && typeof valor === 'object') {
        let cambio = false;
        const nuevo = {};
        for (const k of Object.keys(valor)) {
            const r = imgRecorrerYRemplazar(valor[k], mapa);
            if (r !== valor[k]) cambio = true;
            nuevo[k] = r;
        }
        return cambio ? nuevo : valor;
    }
    return valor;
}

app.get('/admin-migrar-imagenes', verificarAdminOClave, async (req, res) => {
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const seco = String(req.query.seco || '') === '1';
        const maxImgs = Math.min(parseInt(req.query.max, 10) || 40, 120);
        const limiteDocs = Math.min(parseInt(req.query.docs, 10) || IMG_MIGRA_LIMITE_DOCS, 200);

        /* 1) cosechar URLs de hosts bloqueados en productos y config */
        const todas = new Set();
        for (const col of ['productos', 'config']) {
            const snap = await firestore.collection(col).get();
            snap.forEach(docu => imgCosecharUrls(docu.data(), todas));
        }

        /* 2) descargar y volver a alojar cada imagen (una sola vez por URL) */
        const mapa = new Map(); /* url vieja → url nueva */
        const descargas = [];
        let realojadas = 0;
        for (const url of todas) {
            if (descargas.length >= maxImgs) break;
            try {
                let r = await imgDescargar(url);
                if (r.buf.length > IMG_FIRESTORE_MAX && /^image\//.test(r.mime)) {
                    try { r = await imgAchicarPorUrl(url, 1000, 78); } catch (_) {
                        try { r = await imgAchicarPorUrl(url, 800, 66); } catch (_2) { /* se intenta tal cual */ }
                    }
                }
                if (r.buf.length > IMG_FIRESTORE_MAX) throw new Error('supera 640KB incluso achicada');
                const sub = await imgSubirFirestore(r.buf, 'migrada.jpg', r.mime);
                mapa.set(url, sub.url);
                descargas.push({ url: url.slice(0, 90), nueva: sub.url, bytes: r.buf.length });
                realojadas++;
            } catch (e) {
                descargas.push({ url: url.slice(0, 90), error: e.message });
            }
        }

        /* 3) actualizar los documentos que cambiaron */
        const cambios = [];
        let pendientes = false;
        if (!seco) {
            for (const col of ['productos', 'config']) {
                if (cambios.length >= limiteDocs) break;
                const snap = await firestore.collection(col).get();
                for (const docu of snap.docs) {
                    if (cambios.length >= limiteDocs) { pendientes = true; break; }
                    const data = docu.data();
                    const nuevo = {};
                    let cambio = false;
                    for (const k of Object.keys(data)) {
                        const r = imgRecorrerYRemplazar(data[k], mapa);
                        if (r !== data[k]) { nuevo[k] = r; cambio = true; }
                    }
                    if (cambio) {
                        await docu.ref.update(nuevo);
                        cambios.push({ coleccion: col, id: docu.id, campos: Object.keys(nuevo) });
                    }
                }
            }
        }

        console.log('🖼️ [IMG-PROPIAS] migración: ' + realojadas + ' imágenes realojadas, ' + cambios.length + ' documentos actualizados');
        res.json({
            success: true, seco, urlsEncontradas: todas.size,
            imagenesRealojadas: realojadas, descargas,
            documentosActualizados: cambios,
            nota: pendientes ? 'quedaron documentos pendientes; correr de nuevo' : ''
        });
    } catch (e) {
        console.error('❌ /admin-migrar-imagenes:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ========== [HOSTING-DEPLOY 2026-12-04-R3] PUBLICAR FRONTEND DIRECTO A FIREBASE HOSTING ========== */
/* R3: arreglo del sitio — el API ya regresa el nombre del sitio como ruta larga
   ("projects/PROYECTO/sites/ID") y el R2 armaba URLs malas (por eso daba 404 de
   Google al crear la versión). Ahora SIEMPRE se toma el último tramo del nombre
   como ID del sitio y se arman todas las URLs con ese ID. Sin otros cambios.
/* Puerta nueva y AISLADA (no toca ninguna ruta existente del backend).
   Publica archivos de la tienda (index.html, bunito-voz/*, imagenes) en Firebase
   Hosting SIN consola de Firebase, SIN CLI y SIN credenciales nuevas: usa la misma
   cuenta de servicio que ya usa este backend.
   Clave del agente: AGB-74K2-9013.
   Flujo idéntico al de firebase-tools:
     1. versions.create                      → POST /projects/-/sites/SITIO/versions
     2. populateFiles  (mapa ruta → hash)    → POST /VERSIÓN:populateFiles
        (hash = SHA256 del contenido COMPRIMIDO en gzip nivel 9)
     3. upload                               → POST {uploadUrl}/{hash}  cuerpo = contenido gzip
        (con Authorization Bearer, igual que el CLI)
     4. finalize + config (rewrites/headers) → PATCH .../versions/ID?updateMask=status,config
     5. release en canal live                → POST .../channels/live/releases?versionName=...
   Uso:
     POST /admin-frontend-deploy        headers: x-clave: AGB-74K2-9013
     body: { files: [ { path: "/bunito-voz/voz-1.js", b64: "..." } ],
             mensaje: "...", hasta: "publicar" }
       hasta = "validar" | "publicar"  (por defecto "publicar")
     GET  /admin-frontend-despliegues?clave=AGB-74K2-9013   → ultimas 5 publicaciones
*/
const DH_ZLIB = require('zlib');
const DH_HOSTING_API = 'https://firebasehosting.googleapis.com/v1beta1';
const DH_PID = 'bonumktp';
const DH_CLAVE = 'AGB-74K2-9013';

async function dhToken() {
    let cred = null;
    try { cred = admin.app().options.credential; } catch (e) { cred = null; }
    if (!cred || typeof cred.getAccessToken !== 'function') throw new Error('La credencial de Firebase no permite tokens de despliegue');
    const t = await cred.getAccessToken();
    if (!t || !t.access_token) throw new Error('No se pudo obtener el token de despliegue');
    return t.access_token;
}

async function dhSitio(token) {
    const r = await fetch(DH_HOSTING_API + '/projects/' + DH_PID + '/sites', { headers: { 'Authorization': 'Bearer ' + token } });
    if (!r.ok) throw new Error('No pude listar los sitios de hosting (HTTP ' + r.status + ')');
    const d = await r.json();
    const ss = d.sites || [];
    if (!ss.length) throw new Error('El proyecto no tiene sitios de hosting');
    /* El API puede regresar el nombre como "sites/ID", "projects/PROYECTO/sites/ID"
       o incluso con número de proyecto: SIEMPRE tomamos el último tramo como ID. */
    const elegido = ss.find(s => String(s.name || '').split('/').pop() === DH_PID) || ss[0];
    const siteId = String(elegido.name || '').split('/').pop();
    if (!/^[A-Za-z0-9-]+$/.test(siteId)) throw new Error('Nombre de sitio no reconocido: ' + elegido.name);
    console.log('[HOSTING-DEPLOY] sitio resuelto:', elegido.name, '→ siteId:', siteId);
    return siteId; /* SOLO el id, ej. "bonumktp" */
}

/* Configuración de la tienda (misma que el firebase.json del repositorio) */
function dhConfig() {
    return {
        rewrites: [
            { glob: '/producto/**', path: '/index.html' },
            { glob: '**', path: '/index.html' }
        ],
        headers: [
            { glob: '/manifest.json', headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=3600' } }
        ]
    };
}

app.post('/admin-frontend-deploy', async (req, res) => {
    try {
        const claveOk = (req.get('x-clave') === DH_CLAVE) || ((req.body || {}).clave === DH_CLAVE);
        if (!claveOk) return res.status(403).json({ success: false, error: 'Clave incorrecta' });
        let firebaseListo = true;
        try { admin.app(); } catch (e) { firebaseListo = false; }
        if (!firebaseListo) return res.status(500).json({ success: false, error: 'Firebase no inicializado en este servidor' });

        const files = (req.body || {}).files || [];
        const hasta = (req.body || {}).hasta || 'publicar';
        const mensaje = String((req.body || {}).mensaje || 'Actualizacion de la tienda').slice(0, 200);
        if (!Array.isArray(files) || !files.length) return res.status(400).json({ success: false, error: 'Falta files[]' });
        if (files.length > 40) return res.status(400).json({ success: false, error: 'Demasiados archivos (max 40)' });

        const limpio = [];
        let totalBytes = 0;
        for (const f of files) {
            const ruta = String((f || {}).path || '');
            if (!/^\/[A-Za-z0-9._\/-]+$/.test(ruta) || ruta.indexOf('..') >= 0) return res.status(400).json({ success: false, error: 'Ruta invalida: ' + ruta });
            let buf = null;
            try { buf = Buffer.from(String((f || {}).b64 || ''), 'base64'); } catch (e) { buf = null; }
            if (!buf || !buf.length) return res.status(400).json({ success: false, error: 'Archivo vacio o b64 invalido: ' + ruta });
            totalBytes += buf.length;
            /* hash igual que firebase-tools: SHA256 del contenido COMPRIMIDO en gzip (nivel 9) */
            const gz = DH_ZLIB.gzipSync(buf, { level: 9 });
            limpio.push({ ruta, buf, gz, hash: crypto.createHash('sha256').update(gz).digest('hex') });
        }
        if (totalBytes > 8 * 1024 * 1024) return res.status(400).json({ success: false, error: 'Contenido demasiado grande (max 8MB)' });

        const token = await dhToken();
        const siteId = await dhSitio(token);

        /* 1) crear version */
        let r = await fetch(DH_HOSTING_API + '/projects/' + DH_PID + '/sites/' + siteId + '/versions', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'CREATED' })
        });
        if (!r.ok) throw new Error('versions.create HTTP ' + r.status + ' — ' + (await r.text()).slice(0, 300));
        const ver = await r.json();
        const versionName = ver.name;

        /* 2) pedir hashes pendientes de subir (mapa { ruta: hash }, igual que firebase-tools) */
        r = await fetch(DH_HOSTING_API + '/projects/' + DH_PID + '/sites/' + siteId + '/versions/' + versionName.split('/').pop() + ':populateFiles', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: limpio.reduce((m, f) => { m[f.ruta] = f.hash; return m; }, {}) })
        });
        if (!r.ok) throw new Error('populateFiles HTTP ' + r.status + ' — ' + (await r.text()).slice(0, 300));
        const pop = await r.json();
        const uploadUrl = pop.uploadUrl;
        const necesarios = pop.uploadRequiredHashes || [];

        const resultado = [];
        if (hasta !== 'validar' && uploadUrl) {
            for (const f of limpio) {
                if (necesarios.indexOf(f.hash) < 0) {
                    resultado.push({ ruta: f.ruta, hash: f.hash, subido: false, nota: 'ya estaba en el servidor' });
                    continue;
                }
                const ru = await fetch(uploadUrl + '/' + f.hash, {
                    method: 'POST',
                    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
                    body: f.gz /* se sube el contenido COMPRIMIDO, igual que firebase-tools */
                });
                if (!ru.ok) throw new Error('upload ' + f.ruta + ' HTTP ' + ru.status + ' — ' + (await ru.text()).slice(0, 200));
                resultado.push({ ruta: f.ruta, hash: f.hash, subido: true, bytes: f.buf.length });
            }
        }
        if (hasta === 'validar') {
            return res.json({ success: true, modo: 'validar', sitio: DH_PID + '/' + siteId, version: versionName, archivos: limpio.map(f => ({ ruta: f.ruta, bytes: f.buf.length, hash: f.hash })) });
        }

        /* 3) finalizar versión CON la configuración (rewrites/headers) y updateMask */
        const vid = versionName.split('/').pop();
        r = await fetch(DH_HOSTING_API + '/projects/' + DH_PID + '/sites/' + siteId + '/versions/' + vid + '?updateMask=status,config', {
            method: 'PATCH',
            headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'FINALIZED', config: dhConfig() })
        });
        if (!r.ok) throw new Error('versions.patch HTTP ' + r.status + ' — ' + (await r.text()).slice(0, 300));

        /* 4) publicar en el canal LIVE (igual que firebase-tools) */
        const versionCanon = 'projects/' + DH_PID + '/sites/' + siteId + '/versions/' + versionName.split('/').pop();
        r = await fetch(DH_HOSTING_API + '/projects/' + DH_PID + '/sites/' + siteId + '/channels/live/releases?versionName=' + encodeURIComponent(versionCanon), {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: mensaje })
        });
        if (!r.ok) throw new Error('releases.create HTTP ' + r.status + ' — ' + (await r.text()).slice(0, 300));
        const release = await r.json();
        res.json({ success: true, modo: 'publicar', sitio: DH_PID + '/' + siteId, version: versionName, release: { name: release.name, type: release.type }, archivos: resultado });
    } catch (e) {
        console.error('[HOSTING-DEPLOY] error:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/admin-frontend-despliegues', async (req, res) => {
    try {
        if (req.get('x-clave') !== DH_CLAVE && req.query.clave !== DH_CLAVE) return res.status(403).json({ success: false, error: 'Clave incorrecta' });
        const token = await dhToken();
        const siteId = await dhSitio(token);
        const r = await fetch(DH_HOSTING_API + '/projects/' + DH_PID + '/sites/' + siteId + '/releases?pageSize=5', { headers: { 'Authorization': 'Bearer ' + token } });
        if (!r.ok) throw new Error('releases.list HTTP ' + r.status);
        const d = await r.json();
        res.json({ success: true, sitio: DH_PID + '/' + siteId, releases: (d.releases || []).map(x => ({ name: x.name, version: (x.version && x.version.name) || '', type: x.type, mensaje: x.message, fecha: x.releaseTime || x.createTime })) });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});
/* ========== FIN [HOSTING-DEPLOY 2026-12-04-R2] ========== */

/* ============================================================
   ========== [FLASH-200 2026-12-11] SECCION FLASH EXCLUSIVA ==========
   Pedido textual de Alberto: «pon prioridad de buscar juguetes, audifonos,
   maquillajes, ropa, gorras, lentes, joyeria, accesorios, gadget de cocina,
   libros de colorear, cosas para niñas, cosas para niños, juguetes para niñas,
   juguetes para niños, juguetes para bebes, accesorios para mascotas entre otros».

   REGLAS DE LA CASA que aquí se aplican SIEMPRE:
   - FLASH solo productos MENORES a $120 MXN ya con la fórmula de siempre
     (calcularPrecioVenta + dólar mínimo $20). Si no cumple, NO entra.
   - PRIMERO se llenan 100 de AliExpress (buscador AEFIX real) y DESPUÉS
     100 de CJ Dropshipping (API propia), en ese orden exacto.
   - Variedad: cada tanda usa UNA palabra de la lista priorizada, las
     categorías rotan y NUNCA se repite un producto (sku + refHash + nombre,
     comparado contra TODA la tienda, no solo contra Flash).
   - Categoría: SIEMPRE oficial (normalizarCategoriaOficial) — antecedente
     permanente de la limpieza 2026-12-11.
   - Sin imágenes genéricas: solo la foto real del proveedor (https, sin
     placehold/picsum/noimage). Sin foto real, NO entra.
   - Tandas: el trabajo se hace en tandas pequeñas para no tumbar al servidor
     gratis de Render. Cualquier ping de vida (/health o el auto-ping de cada
     10 min) dispara la siguiente tanda si toca. También se puede forzar con
     POST /admin-flash-tanda y ver el avance con GET /admin-flash-estado
     (headers: x-clave).
   - Limpieza al arrancar: los Flash viejos con precio >= $120 se eliminan
     (regla de la casa: en FLASH todo cuesta MENOS de $120 MXN).
   ============================================================ */
const FLASH_DOC = 'flash_200';
const FLASH_OBJETIVO = { AE: 100, CJ: 100 };
const FLASH_PRECIO_MAX = 120;        /* regla de la casa */
const FLASH_MARGEN_MIN = 50;         /* [FLASH-MARGEN50 v9.3] ganancia mínima 50% en Flash (regla del dueño) */
const FLASH_COSTO_USD_MAX = 3.9;     /* con la fórmula de siempre da menos de $120 */
const FLASH_COSTO_USD_MIN = 0.30;    /* piso para no meter chatarra de centavos */
const FLASH_MAX_POR_TANDA = 20;   /* tandas mas grandes: menos tandas, menos lecturas */
const FLASH_VUELTAS_MAX = 4;         /* vueltas a la lista antes de declarar máximo alcanzado */
const FLASH_PAUSA_ENTRE_PINGS = 5 * 60 * 1000; /* mínimo entre tandas automáticas (5 min) */
let flashEnMarcha = false;
let flashUltimoIntento = 0;
let flashBorradosViejos = 0;

/* Lista priorizada EXACTA que pidió Alberto (primero sus palabras, después
   «entre otros»). Las APIs buscan mejor en inglés; la etiqueta es la palabra
   de Alberto y la cat es la categoría oficial donde debe caer. */
const FLASH_KW = [
    { kwAE: 'toy',              kwCJ: 'toy',              cat: 'Juguetes',                et: 'juguetes' },
    { kwAE: 'wireless earphone',kwCJ: 'bluetooth earphone',cat: 'Gadgets y bocinas',      et: 'audifonos' },
    { kwAE: 'makeup set',       kwCJ: 'makeup',           cat: 'Belleza y maquillajes',   et: 'maquillajes' },
    { kwAE: 'women top',        kwCJ: 'women top',        cat: 'Ropa de mujer',           et: 'ropa' },
    { kwAE: 'baseball cap',     kwCJ: 'baseball cap',     cat: 'Lentes y gorras',         et: 'gorras' },
    { kwAE: 'sunglasses',       kwCJ: 'sunglasses',       cat: 'Lentes y gorras',         et: 'lentes' },
    { kwAE: 'jewelry set',      kwCJ: 'jewelry',          cat: 'Joyería y relojes',       et: 'joyeria' },
    { kwAE: 'phone case',       kwCJ: 'phone case',       cat: 'Celulares y Accesorios',  et: 'accesorios' },
    { kwAE: 'kitchen gadget',   kwCJ: 'kitchen gadget',   cat: 'Gadgets de cocina',       et: 'gadget de cocina' },
    { kwAE: 'coloring book',    kwCJ: 'coloring book',    cat: 'Libros y cursos',         et: 'libros de colorear' },
    { kwAE: 'girls hair accessories', kwCJ: 'girls accessories', cat: 'Ropa de niños',     et: 'cosas para niñas' },
    { kwAE: 'boys accessories', kwCJ: 'boys accessories', cat: 'Ropa de niños',           et: 'cosas para niños' },
    { kwAE: 'doll toy',         kwCJ: 'doll',             cat: 'Juguetes',                et: 'juguetes para niñas' },
    { kwAE: 'toy car kids',     kwCJ: 'toy car',          cat: 'Juguetes',                et: 'juguetes para niños' },
    { kwAE: 'baby toy',         kwCJ: 'baby toy',         cat: 'Juguetes',                et: 'juguetes para bebes' },
    { kwAE: 'pet accessories',  kwCJ: 'pet accessories',  cat: 'Accesorios para mascotas',et: 'accesorios para mascotas' },
    { kwAE: 'plush toy',        kwCJ: 'plush',            cat: 'Peluches',                et: 'peluches' },
    { kwAE: 'mini backpack',    kwCJ: 'backpack',         cat: 'Bolsas',                  et: 'mochilas' },
    { kwAE: 'led night light',  kwCJ: 'night light',      cat: 'Luces y lámparas',        et: 'luces' },
    { kwAE: 'men tshirt',       kwCJ: 'men t-shirt',      cat: 'Ropa de hombre',          et: 'ropa de hombre' },
    { kwAE: 'hair accessories', kwCJ: 'hair accessories', cat: 'Accesorios de mujer',     et: 'accesorios de mujer' },
    { kwAE: 'stationery set',   kwCJ: 'stationery',       cat: 'Papelería y oficina',     et: 'papeleria' },
    { kwAE: 'storage organizer',kwCJ: 'storage box',      cat: 'Hogar y jardín',          et: 'hogar' },
    { kwAE: 'resistance band',  kwCJ: 'resistance band',  cat: 'Equipo de gym',           et: 'gym' },
    { kwAE: 'wrist watch',      kwCJ: 'wrist watch',      cat: 'Joyería y relojes',       et: 'relojes' },
    /* [V9.5] la lista COMPLETA que pidió Alberto 2026-12-14: celulares,
       smart watch, gadget de baño, ropa interior de hombre y de mujer,
       abrigos, estantes, juego de cuchillos, juego de cucharas, audífonos */
    { kwAE: 'phone accessories',kwCJ: 'phone accessories',cat: 'Celulares y Accesorios',  et: 'celulares' },
    { kwAE: 'smart watch',      kwCJ: 'smart watch',      cat: 'Joyería y relojes',       et: 'smart watch' },
    { kwAE: 'headphones',       kwCJ: 'headphones',       cat: 'Gadgets y bocinas',       et: 'audifonos' },
    { kwAE: 'bathroom gadget',  kwCJ: 'bathroom accessories', cat: 'Hogar y jardín',      et: 'gadget de bano' },
    { kwAE: 'men underwear',    kwCJ: 'men underwear',    cat: 'Ropa de hombre',          et: 'ropa interior hombre' },
    { kwAE: 'women underwear',  kwCJ: 'women underwear',  cat: 'Ropa de mujer',           et: 'ropa interior mujer' },
    { kwAE: 'winter coat',      kwCJ: 'jacket',           cat: 'Ropa de hombre',          et: 'abrigos' },
    { kwAE: 'shelf rack',       kwCJ: 'shelf rack',       cat: 'Hogar y jardín',          et: 'estantes' },
    { kwAE: 'knife set',        kwCJ: 'knife set',        cat: 'Gadgets de cocina',       et: 'juego de cuchillos' },
    { kwAE: 'spoon set',        kwCJ: 'cutlery set',      cat: 'Gadgets de cocina',       et: 'juego de cucharas' }
];

function flashLimpiaNombre(n) {
    return String(n || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ').slice(0, 90);
}

function flashLimpiaHtml(x) {
    return String(x || '').replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
        .replace(/\s+/g, ' ').trim();
}

/* ===== [IA-TEXTOS v9.8] Nombres y descripciones en espanol para el llenado
   automatico (pedido de Alberto: nada de nombres ni textos en ingles en la tienda).
   1) flashNombreEs: traduce el titulo del proveedor con diccionario EN->ES.
   2) flashDescripcionEs: descripcion natural en espanol (2-3 frases) con plantillas
      variadas por familia; el texto definitivo lo pule la IA del agente despues
      (los docs llevan textoAuto:true para que el agente sepa cuales debe reescribir). */

const NOMBRES_ES_DIC = {
    'smart': 'Inteligente', 'wireless': 'Inalámbrico', 'bluetooth': 'Bluetooth', 'rechargeable': 'Recargable',
    'portable': 'Portátil', 'mini': 'Mini', 'electric': 'Eléctrico', 'digital': 'Digital', 'automatic': 'Automático',
    'magnetic': 'Magnético', 'adjustable': 'Ajustable', 'foldable': 'Plegable', 'folding': 'Plegable',
    'waterproof': 'Impermeable', 'stainless': 'Inoxidable', 'steel': 'Acero', 'silicone': 'Silicón',
    'watch': 'Reloj', 'earbuds': 'Audífonos', 'earphone': 'Audífonos', 'headphones': 'Audífonos',
    'headset': 'Audífonos', 'speaker': 'Bocina', 'phone': 'Celular', 'smartphone': 'Celular',
    'charger': 'Cargador', 'cable': 'Cable', 'case': 'Funda', 'cover': 'Funda', 'holder': 'Soporte',
    'stand': 'Base', 'mount': 'Soporte', 'bracket': 'Soporte', 'strap': 'Correa', 'band': 'Correa',
    'power bank': 'Batería portátil', 'camera': 'Cámara', 'drone': 'Dron', 'projector': 'Proyector',
    'keyboard': 'Teclado', 'mouse': 'Mouse', 'laptop': 'Laptop', 'tablet': 'Tablet', 'console': 'Consola',
    'controller': 'Control', 'gamepad': 'Control', 'gaming': 'Para juego', 'led': 'LED',
    'light': 'Luz', 'lights': 'Luces', 'lamp': 'Lámpara', 'bulb': 'Bombillo', 'string': 'Serie',
    'solar': 'Solar', 'garden': 'Jardín', 'outdoor': 'Exterior', 'indoor': 'Interior',
    'night': 'Nocturna', 'alarm': 'Alarma', 'clock': 'Reloj', 'humidifier': 'Humidificador',
    'diffuser': 'Difusor', 'purifier': 'Purificador', 'heater': 'Calentador', 'fan': 'Ventilador',
    'massager': 'Masajeadora', 'massage': 'Masaje', 'scale': 'Báscula', 'thermometer': 'Termómetro',
    'pressure': 'Presión', 'monitor': 'Monitor', 'fitness': 'Fitness', 'sport': 'Deportivo',
    'running': 'Correr', 'yoga': 'Yoga', 'gym': 'Gimnasio', 'resistance': 'Resistencia',
    'dumbbell': 'Mancuerna', 'jump rope': 'Cuerda para saltar',
    'dress': 'Vestido', 'blouse': 'Blusa', 'shirt': 'Camisa', 't-shirt': 'Playera', 'tshirt': 'Playera',
    'pants': 'Pantalón', 'jeans': 'Pantalón', 'shorts': 'Shorts', 'leggings': 'Leggings',
    'skirt': 'Falda', 'jacket': 'Chamarra', 'coat': 'Abrigo', 'hoodie': 'Sudadera', 'sweater': 'Suéter',
    'cardigan': 'Chaqueta tejida', 'vest': 'Chaleco', 'suit': 'Traje', 'blazer': 'Saco',
    'underwear': 'Ropa interior', 'bra': 'Sostén', 'pajamas': 'Pijama', 'socks': 'Calcetines',
    'shapewear': 'Faja modeladora', 'waist': 'Cintura', 'trainer': 'Entrenador', 'bodysuit': 'Body',
    'swimwear': 'Traje de baño', 'bikini': 'Bikini', 'swimsuit': 'Traje de baño', 'towel': 'Toalla',
    'shoes': 'Zapatos', 'sneakers': 'Tenis', 'sandals': 'Sandalias', 'slippers': 'Pantuflas',
    'boots': 'Botas', 'heels': 'Tacones', 'loafers': 'Mocasines', 'slides': 'Sandalias',
    'insoles': 'Plantillas', 'size': 'Talla', 'shoe': 'Zapato',
    'bag': 'Bolsa', 'handbag': 'Bolso', 'backpack': 'Mochila', 'shoulder': 'De hombro',
    'crossbody': 'Bandolera', 'wallet': 'Cartera', 'purse': 'Bolso', 'luggage': 'Maleta',
    'belt': 'Cinturón', 'scarf': 'Bufanda', 'gloves': 'Guantes', 'beanie': 'Gorrito',
    'cap': 'Gorra', 'hat': 'Sombrero', 'sunglasses': 'Lentes de sol', 'glasses': 'Lentes',
    'eyewear': 'Lentes', 'jewelry': 'Joyería', 'necklace': 'Collar', 'earrings': 'Aretes',
    'bracelet': 'Pulsera', 'ring': 'Anillo', 'watch band': 'Correa de reloj', 'hair': 'Cabello',
    'comb': 'Peine', 'brush': 'Brocha', 'clip': 'Pinza', 'scrunchie': 'Liga de tela', 'bun': 'Chongo',
    'makeup': 'Maquillaje', 'lipstick': 'Labial', 'mascara': 'Máscara', 'eyeliner': 'Delineador',
    'foundation': 'Base', 'powder': 'Polvo', 'palette': 'Paleta', 'nail': 'Uñas', 'file': 'Lima',
    'serum': 'Suero facial', 'cream': 'Crema', 'lotion': 'Loción', 'skincare': 'Cuidado de la piel',
    'face': 'Facial', 'facial': 'Facial', 'body': 'Corporal', 'sunscreen': 'Protector solar',
    'toner': 'Tónico', 'cleanser': 'Limpiador', 'mask': 'Mascarilla', 'perfume': 'Perfume',
    'fragrance': 'Fragancia', 'roller': 'Rodillo', 'gua sha': 'Gua sha', 'trimmer': 'Recortadora',
    'clipper': 'Máquina de cortar', 'dryer': 'Secadora', 'straightener': 'Plancha', 'curler': 'Rizador',
    'steamer': 'Vaporera', 'iron': 'Plancha', 'epilator': 'Depiladora', 'shaver': 'Rasuradora',
    'kitchen': 'Cocina', 'cookware': 'Batería de cocina', 'pan': 'Sartén', 'pot': 'Olla',
    'knife': 'Cuchillo', 'knives': 'Cuchillos', 'knife set': 'Juego de cuchillos', 'cutlery': 'Cubiertos',
    'spoon': 'Cuchara', 'spoons': 'Cucharas', 'fork': 'Tenedor', 'chopsticks': 'Palillos',
    'slicer': 'Rebanadora', 'peeler': 'Pelador', 'grater': 'Rallador', 'cutter': 'Cortador',
    'opener': 'Abrelatas', 'can': 'Lata', 'jar': 'Frasco', 'bottle': 'Botella', 'mug': 'Taza',
    'cup': 'Vaso', 'straw': 'Popote', 'lunch': 'Lonchera', 'box': 'Caja', 'container': 'Contenedor',
    'storage': 'Organizador', 'organizer': 'Organizador', 'rack': 'Estante', 'shelf': 'Estante',
    'shelves': 'Estantería', 'hook': 'Gancho', 'hanger': 'Gancho para ropa', 'drawer': 'Cajón',
    'air fryer': 'Freidora de aire', 'blender': 'Licuadora', 'juicer': 'Extractor', 'mixer': 'Batidora',
    'coffee': 'Café', 'espresso': 'Espresso', 'kettle': 'Hervidor', 'toaster': 'Tostador',
    'sealer': 'Selladora', 'vacuum': 'Aspiradora', 'dispenser': 'Dispensador', 'sprayer': 'Rociador',
    'soap': 'Jabón', 'shampoo': 'Champú', 'toothbrush': 'Cepillo dental', 'bathroom': 'Baño',
    'bath': 'Baño', 'shower': 'Regadera', 'drain': 'Drenaje', 'toilet': 'Inodoro',
    'pillow': 'Almohada', 'blanket': 'Cobija', 'quilt': 'Edredón', 'sheet': 'Sábana',
    'curtain': 'Cortina', 'rug': 'Alfombra', 'mat': 'Tapete', 'carpet': 'Alfombra',
    'plant': 'Planta', 'planter': 'Maceta', 'pot holder': 'Agarradera', 'apron': 'Mandil',
    'toy': 'Juguete', 'toys': 'Juguetes', 'kids': 'Niños', 'children': 'Niños', 'girls': 'Niñas',
    'boys': 'Niños', 'baby': 'Bebé', 'doll': 'Muñeca', 'plush': 'Peluche', 'stuffed': 'Peluche',
    'animal': 'Animal', 'bear': 'Oso', 'bunny': 'Conejo', 'cat': 'Gato', 'dog': 'Perro',
    'puppy': 'Cachorro', 'cartoon': 'Caricatura', 'anime': 'Anime', 'figure': 'Figura',
    'action figure': 'Figura de acción', 'puzzle': 'Rompecabezas', 'blocks': 'Bloques',
    'building blocks': 'Bloques de armar', 'lego': 'Bloques', 'brick': 'Bloques', 'board game': 'Juego de mesa',
    'card game': 'Baraja', 'chess': 'Ajedrez', 'dice': 'Dado', 'rc': 'Control remoto',
    'remote': 'Control', 'control': 'Control', 'racing': 'Carreras', 'track': 'Pista',
    'cars': 'Carritos', 'train': 'Tren', 'rocket': 'Cohete', 'robot': 'Robot', 'stem': 'Educativo',
    'educational': 'Educativo', 'learning': 'Aprendizaje', 'montessori': 'Montessori',
    'sensory': 'Sensorial', 'fidget': 'Antiestrés', 'squishy': 'Blandito', 'slime': 'Slime',
    'bubble': 'Burbujas', 'balloon': 'Globo', 'kite': 'Cometa', 'jumping': 'Saltarín',
    'bounce': 'Rebote', 'swing': 'Columpio', 'slide': 'Resbaladilla', 'sandbox': 'Arena',
    'water gun': 'Pistola de agua', 'bubble gun': 'Pistola de burbujas', 'launcher': 'Lanzador',
    'gun': 'Lanzador', 'dart': 'Dardo', 'bow': 'Arco', 'arrow': 'Flecha', 'yoyo': 'Yoyó',
    'drawing': 'Dibujo', 'painting': 'Pintura', 'coloring': 'Colorear', 'crayons': 'Crayones',
    'markers': 'Marcadores', 'pen': 'Pluma', 'pencil': 'Lápiz', 'notebook': 'Cuaderno',
    'sticker': 'Calcomanía', 'stickers': 'Calcomanías', 'tattoo': 'Tatuaje temporal',
    'school': 'Escolar', 'party': 'Fiesta', 'birthday': 'Cumpleaños', 'christmas': 'Navidad',
    'halloween': 'Halloween', 'valentine': 'San Valentín', 'gift': 'Regalo', 'decor': 'Decoración',
    'decoration': 'Decoración', 'ornament': 'Adorno', 'tree': 'Árbol', 'wreath': 'Corona',
    'garland': 'Guirnalda', 'santa': 'Santa', 'pet': 'Mascota', 'pets': 'Mascotas',
    'collar': 'Collar mascota', 'leash': 'Correa mascota', 'grooming': 'Aseo', 'litter': 'Arena gatuna',
    'feeder': 'Comedero', 'waterer': 'Bebedero', 'bed': 'Cama', 'clothes': 'Ropa',
    'car': 'Auto', 'vehicles': 'Autos', 'bike': 'Bicicleta', 'bicycle': 'Bicicleta',
    'motorcycle': 'Motocicleta', 'helmet': 'Casco', 'tire': 'Llanta', 'wheel': 'Rueda',
    'tool': 'Herramienta', 'tools': 'Herramientas', 'tool set': 'Juego de herramientas',
    'screwdriver': 'Desarmador', 'drill': 'Taladro', 'wrench': 'Llave', 'plier': 'Pinza',
    'hammer': 'Martillo', 'tape': 'Cinta', 'measure': 'Medición', 'tape measure': 'Flexómetro',
    'flashlight': 'Linterna', 'lantern': 'Farol', 'torch': 'Antorcha', 'compass': 'Brújula',
    'camping': 'Campamento', 'fishing': 'Pesca', 'golf': 'Golf', 'basketball': 'Basquetbol',
    'soccer': 'Futbol', 'football': 'Futbol americano', 'baseball': 'Beisbol', 'tennis': 'Tenis',
    'swimming': 'Natación', 'goggles': 'Goggles', 'earplug': 'Tapones', 'women': 'Mujer',
    'men': 'Hombre', 'woman': 'Mujer', 'man': 'Hombre', 'unisex': 'Unisex', 'male': 'Hombre',
    'female': 'Mujer', 'summer': 'Verano', 'winter': 'Invierno', 'autumn': 'Otoño', 'spring': 'Primavera',
    'thermal': 'Térmico', 'warm': 'Abrigador', 'cooling': 'Refrescante', 'breathable': 'Transpirable',
    'cotton': 'Algodón', 'leather': 'Piel', 'velvet': 'Terciopelo', 'mesh': 'Malla',
    'sleeve': 'Manga', 'sleeveless': 'Sin mangas', 'long': 'Largo', 'short': 'Corto',
    'large': 'Grande', 'small': 'Pequeño', 'big': 'Grande', 'high': 'Alto', 'low': 'Bajo',
    'new': '', 'hot': '', 'sale': '', 'dropshipping': '', 'dropship': '', 'shipping': 'Envío',
    'free': 'Gratis', 'fast': 'Rápido', 'gift': 'Regalo', 'style': 'Estilo', 'fashion': 'Moda',
    'trendy': 'En tendencia', 'classic': 'Clásico', 'retro': 'Retro', 'vintage': 'Vintage',
    'kawaii': 'Kawaii', 'aesthetic': 'Estético', 'luxury': 'Lujo', 'premium': 'Premium',
    'set': 'Set', 'pack': 'Pack', 'kit': 'Kit', 'pcs': 'pzas', 'piece': 'Pieza', 'pieces': 'Piezas',
    'color': 'Color', 'colors': 'Colores', 'size chart': 'Guía de tallas', 'usb': 'USB',
    'type-c': 'Tipo-C', 'type c': 'Tipo-C', 'mah': 'mAh', 'watt': 'Watts', 'watts': 'Watts',
    'inch': 'Pulgadas', 'cm': 'cm', 'mm': 'mm', 'ml': 'ml', 'l': 'L', 'kg': 'kg', 'g': 'g',
    'for': 'para', 'with': 'con', 'and': 'y', 'of': 'de', 'the': '', 'in': 'en', 'on': 'en',
    /* [IA-TEXTOS v9.8-b] segunda tanda de palabras muy frecuentes en titulos */
    'call': 'Llamada', 'calling': 'Llamadas', 'air': 'Aire', 'home': 'Hogar', 'house': 'Casa',
    'furniture': 'Muebles', 'vegetable': 'Verduras', 'vegetables': 'Verduras', 'fruit': 'Fruta',
    'fruits': 'Frutas', 'heaters': 'Calentadores', 'warming': 'Calefacción', 'warm': 'Abrigador',
    'screen': 'Pantalla', 'display': 'Pantalla', 'touch': 'Táctil', 'button': 'Botón', 'lock': 'Candado',
    'door': 'Puerta', 'wall': 'Pared', 'window': 'Ventana', 'desk': 'Escritorio', 'table': 'Mesa',
    'mirror': 'Espejo', 'frame': 'Marco', 'photo': 'Foto', 'poster': 'Póster',
    'fridge': 'Refrigerador', 'refrigerator': 'Refrigerador', 'microwave': 'Microondas', 'oven': 'Horno',
    'stove': 'Estufa', 'cooking': 'Cocinar', 'cook': 'Cocinar', 'food': 'Comida', 'bread': 'Pan',
    'cake': 'Pastel', 'mold': 'Molde', 'baking': 'Hornear', 'pastry': 'Repostería', 'candy': 'Dulces',
    'spice': 'Especias', 'spices': 'Especias', 'sauce': 'Salsa', 'oil': 'Aceite', 'vinegar': 'Vinagre',
    'panties': 'Calzones', 'briefs': 'Calzones', 'thong': 'Tanga', 'lingerie': 'Lencería',
    'pajama': 'Pijama', 'robe': 'Bata', 'sweatshirt': 'Sudadera', 'pullover': 'Suéter',
    'jumpsuit': 'Mono', 'overalls': 'Overol', 'denim': 'Mezclilla', 'flannel': 'Franela',
    'lace': 'Encaje', 'silk': 'Seda', 'wool': 'Lana', 'fleece': 'Polar', 'zipper': 'Cierre',
    'pocket': 'Bolsillo', 'gamer': 'Gamer', 'microphone': 'Micrófono', 'mic': 'Micrófono',
    'webcam': 'Cámara web', 'tripod': 'Trípode', 'selfie stick': 'Pal selfie',
    'vehicle': 'Vehículo', 'dashboard': 'Tablero', 'steering': 'Volante', 'seat': 'Asiento',
    'wiper': 'Limpiaparabrisas', 'inverter': 'Inversor', 'radio': 'Radio', 'antenna': 'Antena',
    'lashes': 'Pestañas', 'eyelash': 'Pestañas', 'brows': 'Cejas', 'eyebrow': 'Ceja',
    'blush': 'Rubor', 'concealer': 'Corrector', 'glitter': 'Brillantina', 'matte': 'Mate',
    'black': 'Negro', 'white': 'Blanco', 'red': 'Rojo', 'pink': 'Rosa', 'blue': 'Azul',
    'green': 'Verde', 'yellow': 'Amarillo', 'purple': 'Morado', 'gray': 'Gris', 'grey': 'Gris',
    'brown': 'Café', 'beige': 'Beige', 'gold': 'Dorado', 'silver': 'Plateado', 'transparent': 'Transparente',
    'smartwatch': 'Reloj inteligente', 'smart watch': 'Reloj inteligente',
    'replacement': 'Repuesto', 'refill': 'Recambio', 'filter': 'Filtro', 'filters': 'Filtros',
    'battery': 'Batería', 'batteries': 'Baterías', 'adapter': 'Adaptador', 'plug': 'Enchufe',
    'socket': 'Enchufe', 'cord': 'Cable', 'wire': 'Cable', 'connector': 'Conector',
    'fuse': 'Fusible', 'switch': 'Interruptor', 'sensor': 'Sensor', 'module': 'Módulo',
    'round': 'Redondo', 'square': 'Cuadrado', 'heart': 'Corazón', 'star': 'Estrella',
    'moon': 'Luna', 'sun': 'Sol', 'cloud': 'Nube', 'rainbow': 'Arcoíris', 'flower': 'Flor',
    'butterfly': 'Mariposa', 'unicorn': 'Unicornio', 'dinosaur': 'Dinosaurio', 'dragon': 'Dragón',
    'shark': 'Tiburón', 'whale': 'Ballena', 'horse': 'Caballo', 'pig': 'Cerdo', 'cow': 'Vaca',
    'duck': 'Pato', 'frog': 'Rana', 'turtle': 'Tortuga', 'penguin': 'Pingüino', 'fox': 'Zorro',
    'lion': 'León', 'tiger': 'Tigre', 'elephant': 'Elefante', 'monkey': 'Mono', 'sloth': 'Perezoso',
    'cactus': 'Cactus', 'mushroom': 'Hongo', 'avocado': 'Aguacate', 'pineapple': 'Piña',
    'strawberry': 'Fresa', 'cherry': 'Cereza', 'watermelon': 'Sandía', 'lemon': 'Limón',
    'banana': 'Plátano', 'grape': 'Uva', 'peach': 'Durazno', 'owl': 'Búho', 'bee': 'Abeja',
    'sticker': 'Calcomanía', 'gaming chair': 'Silla gamer', 'boat': 'Barco', 'plane': 'Avión',
    'ship': 'Barco', 'tank': 'Tanque', 'bus': 'Camión', 'truck': 'Camión', 'ambulance': 'Ambulancia',
    'police': 'Policía', 'fire': 'Bombero', 'rescue': 'Rescate', 'army': 'Militar',
    'knife sharpener': 'Afilador', 'scissors': 'Tijeras', 'tweezers': 'Pinza', 'needle': 'Aguja',
    'thread': 'Hilo', 'sewing': 'Costura', 'knitting': 'Tejido', 'yarn': 'Estambre',
    'umbrella': 'Sombrilla', 'raincoat': 'Impermeable', 'poncho': 'Poncho', 'hammock': 'Hamaca',
    'bbq': 'Asador', 'grill': 'Parrilla', 'picnic': 'Pícnic', 'beach': 'Playa', 'pool': 'Alberca',
    'party favor': 'Recuerdito', 'candle': 'Vela', 'candles': 'Velas', 'incense': 'Incienso',
    'vase': 'Florero', 'basket': 'Canasta', 'hamper': 'Cesta', 'bin': 'Basurero', 'trash': 'Basura',
    'clock': 'Reloj', 'watch band': 'Correa de reloj', 'bracelet': 'Pulsera',
    'hair clip': 'Pinza de cabello', 'hair band': 'Liga de cabello', 'headband': 'Diadema',
    'ponytail': 'Cola de caballo', 'wig': 'Peluca', 'extension': 'Extensión',
    'knitted': 'Tejido', 'teddy': 'Osito', 'protein': 'Proteína', 'shake': 'Batido',
    'stirrer': 'Mezcladora', 'sleeve': 'Manga', 'best': '', 'seller': '', 'bestseller': '',
    'mens': 'Hombre', 'womens': 'Mujer', 'stainless steel': 'Acero inoxidable'
};

function flashNombreEs(nombre) {
    let t = ' ' + String(nombre || '').replace(/[\u2019']/g, '').trim() + ' ';
    /* 1) frases largas primero (power bank, air fryer, knife set, smart watch...) */
    const llaves = Object.keys(NOMBRES_ES_DIC).sort((a, b) => b.length - a.length);
    for (const en of llaves) {
        if (!en.includes(' ') && !en.includes('-')) continue;
        const rx = new RegExp('(^|[^A-Za-z])' + en.replace(/-/g, '[- ]') + '($|[^A-Za-z])', 'i');
        if (rx.test(t)) t = t.replace(rx, (m, a, b) => a + NOMBRES_ES_DIC[en] + b);
    }
    /* 2) palabra por palabra (con plural inteligente: heaters -> calentadores) */
    const partes = t.split(/\s+/).map(tok => {
        if (!tok || !/^[A-Za-z][A-Za-z.-]*$/.test(tok)) return tok;
        const lim = tok.toLowerCase().replace(/\./g, '');
        if (lim in NOMBRES_ES_DIC) return NOMBRES_ES_DIC[lim] || '';
        if (lim.length > 3 && lim.endsWith('s')) {
            const base = lim.slice(0, -1);
            if (base in NOMBRES_ES_DIC && NOMBRES_ES_DIC[base]) {
                const es = NOMBRES_ES_DIC[base];
                return es + (/^[A-Za-z]*$/.test(es) ? (/[aeiou]$/.test(es) ? 's' : 'es') : 's');
            }
        }
        return tok;
    }).filter(x => x !== '');
    t = partes.join(' ');
    /* 3) capitalizacion correcta (soporta acentos) y conectores en minuscula */
    t = t.toLowerCase().split(/\s+/).map((w, i) => {
        if (!w) return w;
        if (i > 0 && ['de', 'del', 'y', 'con', 'para', 'en', 'la', 'el', 'los', 'las', 'un', 'una'].includes(w)) return w;
        return w.charAt(0).toUpperCase() + w.slice(1);
    }).join(' ').replace(/\s+/g, ' ').trim();
    return t.slice(0, 80);
}

const PLANTILLAS_ES = {
    juguetes: [
        'Diseñado para las manos pequeñas: entretiene por horas y despierta la imaginación. Materiales resistentes y seguros para el juego de todos los días, ideal para cumpleaños o para sorprender sin motivo.',
        'Un juguete que se vuelve favorito rápido: fácil de usar, seguro y con detalles que encantan a niños y niñas. Perfecto para regalar, para jugar en casa o llevar de paseo.',
        'Diversión garantizada desde el primer momento. Ayuda a la imaginación y a las habilidades motoras mientras los peques juegan libres; resiste el uso diario sin desmoronarse.'
    ],
    tech: [
        'Se vuelve indispensable desde el primer día: funciona sencillo, responde rápido y se conecta sin complicaciones. Un gadget práctico que resuelve algo real de tu rutina sin ser una inversión enorme.',
        'Pensado para acompañarte a diario: cómodo, útil y fácil de configurar. La diferencia se nota en cuanto lo usas; perfecto para ti o para regalar a quien ama la tecnología.',
        'Práctico y bien terminado. Hace exactamente lo que promete y ahorra tiempo cada día; se ve elegante sobre el escritorio, la sala o donde lo pongas.'
    ],
    hogar: [
        'Práctico y fácil de usar, este artículo de hogar se vuelve indispensable desde el primer día. Diseño pensado para durar y facilitar tus rutinas, con acabado limpio que se ve bien en cualquier espacio.',
        'Ahorra tiempo y esfuerzo en las tareas de todos los días. Resistente, fácil de limpiar y con un tamaño justo: lo usarás una y otra vez sin pensarlo.',
        'El detalle que le falta a tu casa: útil, bonito y a precio accesible. Funciona tal cual esperabas y se nota la calidad al tocarlo; ideal también como regalito.'
    ],
    moda: [
        'Cómodo, versátil y con un estilo que combina con todo. Pensado para uso diario, se ajusta a tu ritmo y mantiene buena apariencia lavada tras lavada. Una prenda que vas a querer usar una y otra vez.',
        'El básico que nunca falla: tela agradable, buen corte y un acabado limpio. Combina con todo tu guardarropa y funciona igual para salir que para estar en casa.',
        'Se siente de más precio del que cuesta. Ajuste bonito, material fresco y un estilo que no pasa de moda; pídelo en tu talla y úsalo todo el año.'
    ],
    belleza: [
        'Fácil de usar desde el primer día y con resultados que se notan. Textura agradable, acabado limpio y un formato ideal para llevar contigo o regalar.',
        'Se siente ligero, huele rico y hace su trabajo sin complicaciones. Perfecto para tu rutina diaria; una buena manera de consentirte sin gastar de más.',
        'El detalle que marca la diferencia: práctico, bien terminado y con resultados de primera. Ideal para uso diario o para sorprender a alguien especial.'
    ],
    general: [
        'Producto elegido por su relación calidad-precio: cumple lo que promete, se siente resistente y llega listo para usarse. Ideal para ti o para regalar, con envío gratis a todo México.',
        'Sencillo, útil y bien terminado. Resuelve lo que necesitas sin complicaciones y aguanta el uso diario; una compra que no te va a decepcionar.',
        'Justo lo que buscabas a precio accesible: funciona tal cual la descripción, con acabados limpios y material resistente. Envío gratis a todo México para estrenarlo sin esperar más.'
    ]
};

function flashDescripcionEs(nombre, categoria) {
    const cat = String(categoria || '').toLowerCase();
    let fam = PLANTILLAS_ES.general;
    if (/juguete|peluche|niñ/.test(cat)) fam = PLANTILLAS_ES.juguetes;
    else if (/tecnolog|celular|tablet|laptop|gadget|bocina|aud/.test(cat)) fam = PLANTILLAS_ES.tech;
    else if (/hogar|cocina|jard|luces|electro|auto|herram|mascota/.test(cat)) fam = PLANTILLAS_ES.hogar;
    else if (/ropa|calzado|bolsas|joyer|lentes|moda|accesorio/.test(cat)) fam = PLANTILLAS_ES.moda;
    else if (/belleza|maquillaje|crema|perfume|salud|suplement/.test(cat)) fam = PLANTILLAS_ES.belleza;
    const s = (String(nombre || '') + '|' + Math.floor(Math.random() * 1000));
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return fam[Math.abs(h) % fam.length];
}


async function flashLeeEstado() {
    const d = await firestore.collection('config').doc(FLASH_DOC).get();
    const v = d.exists ? (d.data() || {}) : {};
    return {
        AE: parseInt(v.AE, 10) || 0,
        CJ: parseInt(v.CJ, 10) || 0,
        iAE: parseInt(v.iAE, 10) || 0,
        iCJ: parseInt(v.iCJ, 10) || 0,
        vueltasAE: parseInt(v.vueltasAE, 10) || 0,
        vueltasCJ: parseInt(v.vueltasCJ, 10) || 0,
        secosAE: parseInt(v.secosAE, 10) || 0,
        secosCJ: parseInt(v.secosCJ, 10) || 0,
        paradoAE: !!v.paradoAE,
        paradoCJ: !!v.paradoCJ,
        listo: !!v.listo,
        sembrado: !!v.sembrado,
        hashes: Array.isArray(v.hashes) ? v.hashes : [],
        nombres: Array.isArray(v.nombres) ? v.nombres : [],
        fechaInicio: v.fechaInicio || '',
        ultimaTanda: v.ultimaTanda || ''
    };
}

async function flashGuardaEstado(est) {
    await firestore.collection('config').doc(FLASH_DOC).set(est, { merge: true });
}

/* [FLASH-MARGEN50 v9.3] Precio Flash con las NUEVAS REGLAS del dueño:
   SIN cashback en la fórmula (el producto Flash NO regala cashback, así que el
   precio ya no se infla para financiar ese 5%) y ganancia MÍNIMA 50% (si su
   config global tiene margen mayor, se usa el de su config).
   Peor caso verificado: costo $3.90 x $20 = $78 -> x1.50 = $117 -> $117.99 < $120 ✓ */
async function flashPrecioMxn(costoUsd, envioUsd) {
    const tasa = await cjTasaUsdMxn();
    const costoMxn = ((parseFloat(costoUsd) || 0) + (parseFloat(envioUsd) > 0 ? parseFloat(envioUsd) : 0)) * tasa;
    const r = calcularPrecioVenta({
        costo: costoMxn,
        margen: Math.max(FLASH_MARGEN_MIN, configPrecios.margenDefault),
        cashback: 0
    });
    return r.precioFinal;
}

/* Regla de la casa: en FLASH todo cuesta MENOS de $120 MXN. Los Flash viejos
   que quedaron caros se eliminan al arrancar. */
async function flashLimpiezaFlashViejos() {
    if (!firestore) return 0;
    const q = await firestore.collection('productos').where('tipo', '==', 'Flash').get();
    const borrar = [];
    q.forEach(d => {
        const v = d.data() || {};
        if ((parseFloat(v.precioFinal) || 0) >= FLASH_PRECIO_MAX) borrar.push(d.id);
    });
    for (let i = 0; i < borrar.length; i += 400) {
        const bloque = borrar.slice(i, i + 400);
        const batch = firestore.batch();
        bloque.forEach(id => batch.delete(firestore.collection('productos').doc(id)));
        await batch.commit();
    }
    flashBorradosViejos += borrar.length;
    return borrar.length;
}

/* Todo lo que YA está en la tienda (cualquier tipo) para no repetir ni un
   producto: refHash + sku + nombre normalizado. */
async function flashUsadosDeLaTienda(hashes, nombres) {
    let last = null;
    for (let i = 0; i < 8; i++) {
        let q = firestore.collection('productos').select('refHash', 'sku', 'nombre').limit(300);
        if (last) q = q.startAfter(last);
        const s = await q.get();
        if (s.empty) break;
        s.forEach(d => {
            const v = d.data() || {};
            if (v.refHash) hashes.add(String(v.refHash));
            if (v.sku) hashes.add('SKU:' + String(v.sku).slice(0, 40));
            const nl = flashLimpiaNombre(v.nombre);
            if (nl) nombres.add(nl);
        });
        last = s.docs[s.docs.length - 1];
        if (s.size < 300) break;
    }
}

/* UNA tanda de AliExpress (buscador AEFIX real): 1 palabra priorizada, y de
   esa palabra SOLO entran los que cumplen la fórmula y cuestan menos de $120 */
async function flashTandaAE(est, hashes, nombres) {
    if (est.AE >= FLASH_OBJETIVO.AE) return { publicados: 0 };
    if (est.paradoAE) return { publicados: 0, nota: 'maximo alcanzado' };
    if (!AE_KEY || !AE_SECRET) return { publicados: 0, nota: 'catalogo AliExpress sin configurar' };
    const tok = await aeTokenFresco();
    if (!tok) return { publicados: 0, nota: 'sin token AliExpress' };
    const idx = est.iAE % FLASH_KW.length;
    const kw = FLASH_KW[idx];
    const pageNum = 1 + Math.floor(est.iAE / FLASH_KW.length);
    let publicados = 0, nota = '';
    try {
        const r = await aeBuscarInterno(kw.kwAE, pageNum, 30);
        if (r.ok && r.items.length) {
            for (const it of r.items) {
                if (est.AE + publicados >= FLASH_OBJETIVO.AE) break;
                if (publicados >= FLASH_MAX_POR_TANDA) break;
                const costoUsd = parseFloat(it.costoUsd) || 0;
                const envioUsd = parseFloat(it.envioUsd) > 0 ? parseFloat(it.envioUsd) : 0;
                if (costoUsd < FLASH_COSTO_USD_MIN || (costoUsd + envioUsd) > FLASH_COSTO_USD_MAX) continue;
                const nombre = String(it.nombre || '').trim();
                if (!nombre) continue;
                const nl = flashLimpiaNombre(nombre);
                if (!nl || nombres.has(nl)) continue;
                const sku = 'AE' + String(it.id).replace(/[^A-Za-z0-9]/g, '').slice(0, 30);
                const ref = hashRefPid('AE' + String(it.id));
                if (hashes.has(sku) || hashes.has('SKU:' + sku) || hashes.has(ref)) continue;
                const img = String(it.img || '');
                if (!/^https:/.test(img) || /placehold|picsum|noimage/i.test(img)) continue;
                const precio = await flashPrecioMxn(costoUsd, envioUsd);
                if (!(precio > 0 && precio < FLASH_PRECIO_MAX)) continue;
                const categoria = normalizarCategoriaOficial(kw.cat, nombre, '');
                const productoFinal = {
                    sku,
                    /* [IA-TEXTOS v9.8] nombre en espanol + descripcion ES (nada en ingles) */
                    nombre: (flashNombreEs(nombre) || nombre).slice(0, 90),
                    descripcion: flashDescripcionEs(nombre, categoria),
                    categoria,
                    precioFinal: precio,
                    precioOriginal: Math.round(precio * 1.15 * 100) / 100,
                    descuento: 13,
                    stock: 100,
                    tipo: 'Flash',
                    rating: 0,
                    imagenes: [img],
                    proveedor: 'Bonü',
                    refHash: ref,
                    costoEnvio: 0,
                    envioGratis: true,
                    tasaIVA: 16,
                    fechaAgregado: new Date().toISOString(),
                    /* [FLASH-MARGEN50 v9.3] el Flash NO regala cashback y NO acepta
                       saldo BonüGift: sin ajuste del 5% en el precio, ganancia limpia */
                    cashbackPromo: 0,
                    sinCashback: true,
                    regalo: false,
                    pctBonuGift: 0,
                    flashFuente: 'AliExpress',
                    textoAuto: true   /* [IA-TEXTOS] la IA del agente lo reescribe mejor despues */
                };
                const docRef = await firestore.collection('productos').add(productoFinal);
                await firestore.collection('productos_priv').doc(docRef.id).set({
                    cjPid: 'AE' + String(it.id),
                    cjSku: sku,
                    skuPub: sku,
                    aeUrl: String(it.url || ''),
                    aeCostoUsd: costoUsd,
                    aeEnvioUsd: envioUsd,
                    nombrePriv: nombre.slice(0, 90),
                    fechaPriv: new Date().toISOString()
                }, { merge: true });
                hashes.add(ref); hashes.add('SKU:' + sku); nombres.add(nl);
                publicados++;
            }
        } else {
            nota = r.error ? String(r.error).slice(0, 90) : 'sin resultados';
        }
    } catch (eAE) {
        nota = String(eAE.message || eAE).slice(0, 90);
        if (/RESOURCE_EXHAUSTED|Quota|exhausted/i.test(nota)) nota = 'CUOTA_FIREBASE:' + nota;
    }
    /* [V9.5] cuota agotada NO es palabra seca: no avanza ni marca parado */
    if (/^CUOTA_FIREBASE/.test(nota)) {
        est.secosAE = 0;
        return { publicados, kw: kw.et, nota };
    }
    est.iAE++;
    if (est.iAE % FLASH_KW.length === 0) est.vueltasAE++;
    if (!publicados) est.secosAE++; else est.secosAE = 0;
    if (est.secosAE >= FLASH_KW.length || est.vueltasAE > FLASH_VUELTAS_MAX) est.paradoAE = true;
    return { publicados, kw: kw.et, nota };
}

/* UNA tanda de CJ Dropshipping (API propia de CJ, mismo camino que el import
   del panel): 1 palabra priorizada, variantes reales guardadas en privado para
   el pedido automático, y SOLO entran los menores a $120 con la fórmula */
async function flashTandaCJ(est, hashes, nombres) {
    if (est.CJ >= FLASH_OBJETIVO.CJ) return { publicados: 0 };
    if (est.paradoCJ) return { publicados: 0, nota: 'maximo alcanzado' };
    let token = '';
    try { token = await getCJToken(); } catch (eT) { token = ''; }
    if (!token) return { publicados: 0, nota: 'sin token CJ' };
    const idx = est.iCJ % FLASH_KW.length;
    const kw = FLASH_KW[idx];
    const pageNum = 1 + Math.floor(est.iCJ / FLASH_KW.length);
    let publicados = 0, nota = '';
    try {
        /* [CJPRICE v9.0] Busqueda por nombre EN (productNameEn es el param
           valido para nombres en ingles segun la doc de CJ) + filtro de precio
           EN EL SERVIDOR: CJ solo devuelve productos dentro de la banda de
           costo de Flash ($0.30-$3.90), asi que casi nada se descarta aqui y
           cada tanda aprovecha las 40 posiciones. */
        const r = await fetch(`${CJ_API_URL}/product/list?productNameEn=${encodeURIComponent(kw.kwCJ)}&minPrice=${FLASH_COSTO_USD_MIN}&maxPrice=${FLASH_COSTO_USD_MAX}&pageNum=${pageNum}&pageSize=40`, {
            headers: { 'CJ-Access-Token': token }
        });
        /* [V9.5] CJ caido (502/5xx) NO cuenta como palabra seca: se reintenta
           la misma palabra en la siguiente tanda, sin avanzar el indice */
        if (!r.ok) return { publicados: 0, kw: kw.et, nota: 'CJ_FALLA:HTTP ' + r.status };
        const d = await r.json();
        const lista = (d && d.code === 200 && d.data && Array.isArray(d.data.list)) ? d.data.list : [];
        if (!lista.length) nota = 'sin resultados';
        for (const p of lista) {
            if (est.CJ + publicados >= FLASH_OBJETIVO.CJ) break;
            if (publicados >= FLASH_MAX_POR_TANDA) break;
            /* [SKUFIX v9.1] verificado EN VIVO contra la API de CJ: el /product/list
               NO regresa 'sku' ni 'vid' — el campo correcto del listado es
               'productSku'. Con el campo equivocado TODO se descartaba en el
               if(!sku) y CJ quedaba en cero aunque el buscador sí traía miles de
               productos dentro de la banda de precio ($0.30-$3.90). */
            const pidL = String(p.pid || '').trim();
            const skuL = String(p.productSku || p.sku || '').trim();
            if (!pidL && !skuL) continue;
            if (hashes.has(hashRefPid('CJ' + (pidL || skuL)))) continue;
            let precioUsd = parseFloat(p.sellPrice) || 0;
            let variantes = [], cjVidDefault = '', sku = skuL;
            if (pidL) {
                try {
                    const qRes = await fetch(`${CJ_API_URL}/product/query?pid=${encodeURIComponent(pidL)}`, { headers: { 'CJ-Access-Token': token } });
                    const qData = await qRes.json();
                    const vs = ((qData.data || {}).variants || []);
                    variantes = vs.slice(0, 40).filter(v => v.vid).map(v => ({
                        vid: v.vid, sku: v.variantSku || '', key: v.variantKey || '',
                        precio: parseFloat(v.variantSellPrice) || 0
                    }));
                    const ele = (sku && variantes.find(c => c.sku === sku)) || variantes[0];
                    cjVidDefault = ele ? ele.vid : '';
                    if (!sku && ele) sku = ele.sku || String(ele.vid);
                    /* [SKUFIX v9.1] el costo que manda es el de la variante que
                       de verdad se va a pedir (la default), no el mínimo del
                       listado: así el precio al cliente y el costo real cuadran */
                    const pDef = ele ? ele.precio : 0;
                    if (pDef > 0) precioUsd = pDef;
                    else if (!precioUsd && variantes.length) {
                        const baratos = variantes.map(v => v.precio).filter(x => x > 0);
                        if (baratos.length) precioUsd = Math.min(...baratos);
                    }
                } catch (eV) { /* sin variantes: sigue con el precio del listado */ }
            }
            if (!sku) continue;
            if (hashes.has('SKU:' + sku)) continue;
            if (await skuYaExiste(sku)) { hashes.add('SKU:' + sku); continue; }
            if (precioUsd < FLASH_COSTO_USD_MIN || precioUsd > FLASH_COSTO_USD_MAX) continue;
            const nombre = String(p.productNameEn || p.productName || '').trim();
            if (!nombre) continue;
            const nl = flashLimpiaNombre(nombre);
            if (!nl || nombres.has(nl)) continue;
            const img = String(p.productImage || '');
            if (!/^https:/.test(img) || /placehold|picsum|noimage/i.test(img)) continue;
            const precio = await flashPrecioMxn(precioUsd, 0);
            if (!(precio > 0 && precio < FLASH_PRECIO_MAX)) continue;
            const desc = flashLimpiaHtml(p.productDescription).slice(0, 600) || nombre.slice(0, 240);
            const categoria = normalizarCategoriaOficial(kw.cat, nombre, desc);
            const productoFinal = {
                sku,
                /* [IA-TEXTOS v9.8] nombre en espanol + descripcion ES (nada en ingles) */
                nombre: (flashNombreEs(nombre) || nombre).slice(0, 90),
                descripcion: flashDescripcionEs(nombre, categoria),
                categoria,
                precioFinal: precio,
                precioOriginal: Math.round(precio * 1.15 * 100) / 100,
                descuento: 13,
                stock: parseInt(p.inventory, 10) > 0 ? parseInt(p.inventory, 10) : 100,
                tipo: 'Flash',
                rating: 0,
                imagenes: [img],
                proveedor: 'Bonü',
                refHash: hashRefPid('CJ' + (p.pid || sku)),
                costoEnvio: 0,
                envioGratis: true,
                tasaIVA: 16,
                fechaAgregado: new Date().toISOString(),
                /* [FLASH-MARGEN50 v9.3] el Flash NO regala cashback y NO acepta
                   saldo BonüGift: sin ajuste del 5% en el precio, ganancia limpia */
                cashbackPromo: 0,
                sinCashback: true,
                regalo: false,
                pctBonuGift: 0,
                flashFuente: 'CJ',
                textoAuto: true   /* [IA-TEXTOS] la IA del agente lo reescribe mejor despues */
            };
            const docRef = await firestore.collection('productos').add(productoFinal);
            await firestore.collection('productos_priv').doc(docRef.id).set({
                cjPid: String(p.pid || ''),
                cjVidDefault,
                cjVariantes: variantes,
                cjMapeo: cjVidDefault ? 'auto' : 'sin-sku',
                cjSku: sku,
                skuPub: sku,
                nombrePriv: nombre.slice(0, 90),
                fechaPriv: new Date().toISOString()
            }, { merge: true });
            hashes.add(hashRefPid('CJ' + (p.pid || sku)));
            hashes.add('SKU:' + sku);
            nombres.add(nl);
            publicados++;
        }
    } catch (eCJ) {
        nota = String(eCJ.message || eCJ).slice(0, 90);
        if (/RESOURCE_EXHAUSTED|Quota|exhausted/i.test(nota)) nota = 'CUOTA_FIREBASE:' + nota;
    }
    /* [V9.5] cuota agotada NO es que la palabra esté seca: no avanza ni marca
       parado. Cuando la cuota de Firebase regresa, sigue donde se quedó. */
    if (/^CUOTA_FIREBASE/.test(nota)) {
        est.secosCJ = 0;
        return { publicados, kw: kw.et, nota };
    }
    est.iCJ++;
    if (est.iCJ % FLASH_KW.length === 0) est.vueltasCJ++;
    if (!publicados) est.secosCJ++; else est.secosCJ = 0;
    if (est.secosCJ >= FLASH_KW.length || est.vueltasCJ > FLASH_VUELTAS_MAX) est.paradoCJ = true;
    return { publicados, kw: kw.et, nota };
}

/* Orquestador: PRIMERO AliExpress hasta 100, DESPUÉS CJ hasta 100 (el orden
   exacto que pidió Alberto). Cada llamada publica lo que pueda y guarda el
   avance en Firestore: si Render se reinicia, la siguiente tanda continúa. */
async function flashTanda() {
    if (flashEnMarcha) return { success: false, enMarcha: true, error: 'ya hay una tanda corriendo' };
    if (!firestore) return { success: false, error: 'Firestore no disponible' };
    flashEnMarcha = true;
    const t0 = Date.now();
    try {
        try { await cargarConfigPrecios(); } catch (eC) { /* usa config por defecto */ }
        const est = await flashLeeEstado();
        if (!est.fechaInicio) est.fechaInicio = new Date().toISOString();
        /* la verdad siempre es lo que hay en Firestore: si el doc de avance
           se desincroniza, el conteo real manda */
        try {
            const real = await flashConteoReal();
            est.AE = Math.max(est.AE || 0, real.AE);
            est.CJ = Math.max(est.CJ || 0, real.CJ);
        } catch (eR) { /* sigue con el avance guardado */ }
        const hashes = new Set(est.hashes);
        const nombres = new Set(est.nombres);
        /* la siembra (leer TODA la tienda, ~800 lecturas) se hace UNA sola vez
           por búsqueda; después el avance guardado mantiene el anti-repetidos
           y se ahorra la cuota de Firebase */
        if (!est.sembrado) {
            await flashUsadosDeLaTienda(hashes, nombres);
            est.sembrado = true;
        }
        let resAE = null, resCJ = null;
        if (est.AE < FLASH_OBJETIVO.AE) {
            resAE = await flashTandaAE(est, hashes, nombres);
            est.AE = (est.AE || 0) + (resAE.publicados || 0);
        }
        /* CJ arranca cuando AE llegue a 100 (el orden que pidió Alberto); si
           AliExpress se detiene por máximo alcanzado, CJ no se queda esperando */
        if ((est.AE >= FLASH_OBJETIVO.AE || est.paradoAE) && est.CJ < FLASH_OBJETIVO.CJ) {
            resCJ = await flashTandaCJ(est, hashes, nombres);
            est.CJ = (est.CJ || 0) + (resCJ.publicados || 0);
        }
        if (est.AE >= FLASH_OBJETIVO.AE && est.CJ >= FLASH_OBJETIVO.CJ) est.listo = true;
        est.hashes = [...hashes].slice(0, 3000);
        est.nombres = [...nombres].slice(0, 2000);
        est.ultimaTanda = new Date().toISOString();
        est.listo = est.AE >= FLASH_OBJETIVO.AE && est.CJ >= FLASH_OBJETIVO.CJ;
        await flashGuardaEstado(est);
        if ((resAE && resAE.publicados) || (resCJ && resCJ.publicados)) invalidarCacheProductos();
        return {
            success: true,
            AE: est.AE, CJ: est.CJ,
            total: est.AE + est.CJ,
            listo: !!est.listo,
            paradoAE: !!est.paradoAE, paradoCJ: !!est.paradoCJ,
            tandaAE: resAE ? resAE.publicados : null,
            tandaCJ: resCJ ? resCJ.publicados : null,
            palabraAE: resAE && resAE.kw, palabraCJ: resCJ && resCJ.kw,
            notas: [resAE && resAE.nota, resCJ && resCJ.nota].filter(Boolean),
            ms: Date.now() - t0
        };
    } catch (e) {
        console.error('[FLASH-200] error en tanda:', e.message);
        return { success: false, error: String(e.message || e).slice(0, 200) };
    } finally {
        flashEnMarcha = false;
    }
}

/* Cuenta REAL de Flash en la tienda (sin depender del estado guardado) */
async function flashConteoReal() {
    const q = await firestore.collection('productos').where('tipo', '==', 'Flash').get();
    let ae = 0, cj = 0, otros = 0, caros = 0;
    q.forEach(d => {
        const v = d.data() || {};
        if ((parseFloat(v.precioFinal) || 0) >= FLASH_PRECIO_MAX) { caros++; return; }
        const f = String(v.flashFuente || '');
        if (f === 'AliExpress') ae++;
        else if (f === 'CJ') cj++;
        else otros++;
    });
    return { AE: ae, CJ: cj, otros, caros, total: ae + cj + otros };
}

function flashClaveOk(req) {
    return req.get('x-clave') === 'AGB-74K2-9013';
}

/* Ping de vida: si falta Flash y toca (pasó la pausa), lanza una tanda en
   segundo plano. Lo llaman /health y el auto-ping de cada 10 min: así el
   llenado avanza SOLO con que el servidor esté despierto. */
function flashAutoPing() {
    if (!firestore || flashEnMarcha) return;
    const ahora = Date.now();
    if (ahora - flashUltimoIntento < FLASH_PAUSA_ENTRE_PINGS) return;
    flashUltimoIntento = ahora;
    flashLeeEstado().then(est => {
        if (est.listo) return;
        console.log('[FLASH-200] ping de vida: lanzo tanda (AE ' + est.AE + '/100, CJ ' + est.CJ + '/100)');
        return flashTanda();
    }).then(r => {
        if (r && r.success) console.log('[FLASH-200] tanda automatica: AE ' + r.AE + '/100, CJ ' + r.CJ + '/100');
    }).catch(eF => {
        /* si la cuota diaria de Firebase está agotada, se espera 30 minutos
           para no gastar intentos ni lecturas en vano */
        if (/RESOURCE_EXHAUSTED|Quota|exhausted/i.test(String(eF && eF.message))) {
            flashUltimoIntento = Date.now() + 30 * 60 * 1000;
            console.log('[FLASH-200] cuota de Firebase agotada: pauso el llenado 30 minutos');
        }
    });
}

/* El dueño fuerza una tanda (x-clave) */
app.post('/admin-flash-tanda', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    const r = await flashTanda();
    res.json(r);
});

/* Avance del llenado (x-clave) */
app.get('/admin-flash-estado', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const est = await flashLeeEstado();
        const real = await flashConteoReal();
        res.json({
            success: true,
            objetivo: FLASH_OBJETIVO,
            estado: { AE: est.AE, CJ: est.CJ, listo: est.listo, paradoAE: est.paradoAE, paradoCJ: est.paradoCJ, vueltasAE: est.vueltasAE, vueltasCJ: est.vueltasCJ, ultimaTanda: est.ultimaTanda },
            real,
            borradosViejos: flashBorradosViejos,
            version: 'FLASH-200 v9.5 2026-12-14'
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* Reiniciar la búsqueda (x-clave): borra SOLO el avance guardado, los
   productos Flash ya publicados se quedan (para rehacer desde cero usar
   rehacer=total que además elimina los Flash actuales) */
app.post('/admin-flash-rehacer', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const total = (req.body || {}).rehacer === 'total';
        /* [CJFIX v8.9] ids se declara FUERA del if(total): antes el res.json lo
           leía fuera de su bloque y lanzaba "ids is not defined" (HTTP 500) aun
           cuando el reinicio ya había funcionado, y el script de llenado creía
           que el PREP había fallado. */
        let ids = [];
        if (total) {
            const q = await firestore.collection('productos').where('tipo', '==', 'Flash').get();
            q.forEach(d => ids.push(d.id));
            for (let i = 0; i < ids.length; i += 400) {
                const batch = firestore.batch();
                ids.slice(i, i + 400).forEach(id => batch.delete(firestore.collection('productos').doc(id)));
                await batch.commit();
            }
            flashBorradosViejos = 0;
        }
        await firestore.collection('config').doc(FLASH_DOC).set({
            iAE: 0, iCJ: 0, vueltasAE: 0, vueltasCJ: 0, secosAE: 0, secosCJ: 0,
            paradoAE: false, paradoCJ: false, listo: false, sembrado: false,
            hashes: [], nombres: [],
            fechaInicio: new Date().toISOString(), ultimaTanda: ''
        });
        res.json({ success: true, mensaje: 'avance reiniciado', flashAnterioresEliminados: total ? ids.length : 0 });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* Arranque: limpieza de Flash viejos caros + primera tanda tras 25 s */
async function flashArranque() {
    try {
        if (!firestore) return;
        const n = await flashLimpiezaFlashViejos();
        if (n) {
            console.log('[FLASH-200] limpieza de arranque: ' + n + ' Flash viejos con precio >= 120 eliminados');
            invalidarCacheProductos();
        }
        const est = await flashLeeEstado();
        /* [V9.5] self-heal: si la cuota agotada los marcó parado, al desplegar
           esta versión se les vuelve a dar oportunidad (con las palabras nuevas) */
        if (est.paradoAE || est.paradoCJ) {
            est.paradoAE = false; est.paradoCJ = false;
            est.secosAE = 0; est.secosCJ = 0;
            await flashGuardaEstado(est);
            console.log('[FLASH-200] arranque v9.5: parado reseteado');
        }
        if (!est.listo) {
            console.log('[FLASH-200] arranque: AE ' + est.AE + '/100, CJ ' + est.CJ + '/100 -> primera tanda');
            await flashTanda();
        }
    } catch (e) {
        console.log('[FLASH-200] arranque pendiente: ' + (e && e.message));
    }
}
/* ========== [FLASH-200 2026-12-11] fin ========== */

/* ============================================================
   [FOREVERLAND v9.4 2026-12-14] Slider de JUGUETES que pidió Alberto:
   "abajo del slide Flash, un slide ForeverLand con TODOS los juguetes
   que cuesten menos de $120 MXN, aplicando LA FÓRMULA DEL DUEÑO".
   [V9.4 - NUEVO RANGO que pidió Alberto 2026-12-14]:
   "subamos un poco el rango: de $0.30 USD a $250 pesos mexicanos para
   ForeverLand; y si hay 500 juguetes en este rango, dámelos de 100 en 100".
   LA FÓRMULA DEL DUEÑO (la misma de sus lotes, verbatim):
     precio = r99((costo_mxn * 2) / 0.95 + envio_mxn)
     = costo + 100% de ganancia, ajustado por cashback 5%, + envío REAL de CJ.
   - Fuente: CJ Dropshipping. Búsqueda productNameEn + banda de costo en el
     servidor (la lección v9.1: el campo del listado es productSku).
   - El envío se calcula REAL a México con freightCalculate (mismo cálculo del
     pipeline de lotes) y va INCLUIDO en el precio (envioGratis: true).
   - Regla de la casa: SOLO se publica si el precio queda < $250 MXN
     (antes era $120; el piso de costo sigue en $0.30 USD).
   - Anti-repetidos: mismos hashes/nombres que Flash + toda la tienda.
   - Endpoints: POST /admin-foreverland-tanda, GET /admin-foreverland-estado,
     POST /admin-foreverland-rehacer ({"rehacer":"total"} además lo borra todo).
   - El llenado es AUTÓNOMO: arranque a los 40 s + ping de vida en /health y en
     el autoreparador (misma mecánica que Flash, con su propia pausa de 5 min).
   ============================================================ */
const FL_DOC = 'foreverland_estado';
const FL_OBJETIVO = 500;          /* [V9.4] "si hay 500 juguetes en este rango, dámelos" */
const FL_PRECIO_MAX = 250;        /* [V9.4] nuevo tope que pidió Alberto (antes $120) */
const FL_COSTO_USD_MAX = 5.90;    /* [V9.4] techo matemático de la fórmula del dueño con tope
   $250: (250 / 0.95) / (2 * 20) = 5.937 USD. Con costo mayor es IMPOSIBLE quedar
   bajo $250 aunque el envío sea 0; el filtro real lo aplica la fórmula. */
const FL_COSTO_USD_MIN = 0.30;    /* piso para no meter chatarra de centavos (el mismo de siempre) */
const FL_ENVIO_USD_MAX = 4.50;    /* sólo sanidad: el filtro real es la fórmula del dueño (< $250).
   Verificado en vivo: el envío CJ a MX de juguetes ligeros cuesta ~$2.8-3.5 USD
   y combinado con costos baratos SÍ cabe bajo el tope (ej. $0.60 + $3.40 = $93.99). */
const FL_MAX_POR_TANDA = 100;     /* [V9.4] "de 100 en 100": cada tanda llena hasta 100 juguetes */
const FL_MAX_PAGINAS_TANDA = 14;  /* [V9.4] techo de páginas de CJ evaluadas por tanda (seguridad) */
const FL_VUELTAS_MAX = 8;         /* [V9.4] vueltas máximas sobre las palabras (antes 4; con
   objetivo 500 necesita más profundidad) */
const FL_PAUSA_ENTRE_PINGS = 5 * 60 * 1000; /* mínimo entre tandas automáticas (5 min) */
let flEnMarcha = false;
let flUltimoIntento = 0;

/* [V9.5 SOLO-JUGUETES 2026-12-14] Regla del dueño: en ForeverLand SOLO hay
   juguetes para niños y niñas — NADA más. Doble filtro sobre el nombre
   (normalizado y sin acentos): lista NEGRA de palabras que delatan que NO es
   juguete (limpieza, uñas, cocina real, adornos, mascotas, ropa, joyería,
   llaveros, bolsas, estantes, cuchillos...) y lista BLANCA que exige una
   palabra de juguete. Si el nombre no PRUEBA ser juguete de niños, no entra.
   Así no vuelve a colarse ni una pasta de limpiar, un afilador de cocina,
   un set de uñas, un adorno navideño, un llavero o un juguete para gatos. */
const FL_NO_SUBSTR = ['decor','adorn','naviden','christma','xmas','ornament','statue','estatua','limpiez','clean','sharpe','afilad','cuchill','knife','knive','cuchar','spoon','fork','tenedor','cutlery','cubiert','keychain','key chain','llaver','catnip','maquillaj','makeup','cosmetic','perfum','fraganc','lipstick','labial','nail','postiz','shampoo','toothbrush','cepillo dental','jabon','soap','candle','vela','lamp','lampar','bols','bag','handbag','backpack','mochila','estant','shelf','shelv','organizad','organizer','storage','contened','hanger','percha','cortin','curtain','almohad','pillow','cojin','cushion','jarron','vase','herram','tool','screwdriver','destornill','taladr','drill','cargador','charger','usb','bater','batter','lighter','encended','ashtray','cenic','paragua','umbrella','carter','wallet','earring','arete','necklace','bracelet','pulser','joyer','jewelry','anillo','hairbrush','hair brush','razor','afeitad','sandal','zapato','slipper','pantufl','underwear','boxer','sosten','panty','braga','camiset','shirt','tshirt','dress','vestid','sudader','hoodie','jacket','abrigo','coat','clothing','tablet','laptop','computad','airpod','earphone','audifon','headphon','bocina','speaker','adult','rug','alfombra','tumbler','smart watch','smartwatch','thermo','termo','botella','bottle','lonchera','lunchbox','poster','compras','shopping','hamster'];
const FL_NO_PALABRA = ['cat','dog','pet','gato','gatito','perro','perrito','cachorro','kitten','puppy','bird','pajaro','hamster','mascota','ring','bank','alcancia','comb','peine','sex'];
const FL_SI_PALABRA = ['toy','juguete','doll','muneca','muneco','peluche','plush','stuffed','puzzle','rompecabezas','bloque','bloques','block','blocks','building','brick','lego','fidget','squishy','squish','slime','antiestres','pop it','popit','spinner','action figure','figura','figure','figurine','dinosaur','dino','unicorn','unicornio','teddy','osito','kids','kid','nino','nina','ninos','ninas','children','child','baby','bebe','infant','toddler','educational','educativo','learning','montessori','stem','diecast','die cast','rc','radio control','remote control','coche','carrito','tren','train','marble run','canica','yoyo','yo yo','trompo','spinning top','kite','cometa','burbuja','bubble','plastilina','playdough','play doh','kinetic sand','arena magica','pistola de agua','water gun','water pistol','nerf','dart','bowling','chess','ajedrez','domino','board game','juego de mesa','cartas','card game','maze','laberinto','musical','piano','tambor','drum','xilofono','crayon','pintar','dibujo','drawing','sticker','pegatina','tatuaje','disfraz','costume','titere','puppet','marioneta','robot','walkie talkie','telescopio','telescope','pelota','ball','cocinita','play kitchen','magic cube','cubo magico','rubik','balloon','helicopter','truck','camion','excavator','excavadora','digger','bulldozer','vehicle','vehiculo','miniature','miniatura','pinata','rattle','sonaja','playhouse'];

function flNormTexto(t) {
    return String(t || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

/* true SOLO si el nombre prueba ser juguete de niño/niña */
function flEsJugueteNinos(nombre) {
    const t = flNormTexto(nombre);
    if (!t) return false;
    for (const s of FL_NO_SUBSTR) if (t.indexOf(s) >= 0) return false;
    for (const p of FL_NO_PALABRA) {
        if (new RegExp('(^| )' + p + '(s|es)?( |$)').test(t)) return false;
    }
    for (const b of FL_SI_PALABRA) {
        if (new RegExp('(^| )' + b.split(' ').join(' +') + '(s|es)?( |$)').test(t)) return true;
    }
    return false;
}

/* Palabras de juguetes (inglés, como las entiende CJ). Elegidas DISTINTAS entre
   sí: la búsqueda de CJ con palabras parecidas regresa los mismos primeros
   resultados, así que se alterna bien para llenar de variedad el slider. */
const FL_KW = ['toy', 'plush toy', 'toy car', 'educational toy', 'doll',
               'building blocks', 'puzzle', 'squishy toy', 'fidget toy',
               'stuffed animal', 'dinosaur toy', 'baby toy', 'toy kitchen',
               'bubble toy', 'wooden toy',
               /* [V9.4] palabras extra para llegar a 500 juguetes: más variedad
                  y más profundidad de búsqueda sin repetir resultados */
               'action figure', 'board game', 'bath toy', 'toy train',
               'musical toy', 'rc car', 'marble run'];

async function flLeeEstado() {
    const d = await firestore.collection('config').doc(FL_DOC).get();
    const v = d.exists ? (d.data() || {}) : {};
    return {
        CJ: parseInt(v.CJ, 10) || 0,
        iCJ: parseInt(v.iCJ, 10) || 0,
        vueltasCJ: parseInt(v.vueltasCJ, 10) || 0,
        secosCJ: parseInt(v.secosCJ, 10) || 0,
        paradoCJ: !!v.paradoCJ,
        listo: !!v.listo,
        sembrado: !!v.sembrado,
        hashes: Array.isArray(v.hashes) ? v.hashes : [],
        nombres: Array.isArray(v.nombres) ? v.nombres : [],
        fechaInicio: v.fechaInicio || '',
        ultimaTanda: v.ultimaTanda || ''
    };
}

async function flGuardaEstado(est) {
    await firestore.collection('config').doc(FL_DOC).set(est, { merge: true });
}

/* Envío REAL a México con CJ (el mismo cálculo del pipeline de lotes) */
async function flEnvioUsd(vid) {
    try {
        const token = await getCJToken();
        const r = await fetch(`${CJ_API_URL}/logistic/freightCalculate`, {
            method: 'POST',
            headers: { 'CJ-Access-Token': token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ startCountryCode: 'CN', endCountryCode: 'MX', products: [{ quantity: 1, vid }] })
        });
        const d = await r.json();
        const lf = Array.isArray(d && d.data) ? d.data : (((d && d.data) || {}).list || []);
        const ok = (lf || []).filter(x => x && (parseFloat(x.logisticPrice) || 0) > 0)
            .sort((a, b) => (parseFloat(a.logisticPrice) || 0) - (parseFloat(b.logisticPrice) || 0));
        if (ok.length) return { usd: Math.round((parseFloat(ok[0].logisticPrice) || 0) * 100) / 100, metodo: String(ok[0].logisticName || '') };
    } catch (e) { /* sin dato de envío: el candidato se descarta */ }
    return null;
}

/* LA FÓRMULA DEL DUEÑO, verbatim: costo_mxn*2/0.95 + envio_mxn, redondeo .99 */
async function flPrecioMxn(costoUsd, envioUsd) {
    const tasa = await cjTasaUsdMxn();
    const costoMxn = (parseFloat(costoUsd) || 0) * tasa;
    const envioMxn = (parseFloat(envioUsd) > 0 ? parseFloat(envioUsd) : 0) * tasa;
    return redondeo99((costoMxn * 2) / 0.95 + envioMxn);
}

/* UNA tanda de juguetes ForeverLand ([V9.4] ahora DE 100 EN 100 como pidió
   Alberto): página tras página de CJ (palabras que rotan solas) hasta llenar
   el lote, SOLO los que con la fórmula del dueño quedan por debajo de $250 MXN */
async function flTandaCJ(est, hashes, nombres) {
    if (est.CJ >= FL_OBJETIVO) return { publicados: 0 };
    if (est.paradoCJ) return { publicados: 0, nota: 'maximo alcanzado' };
    let token = '';
    try { token = await getCJToken(); } catch (eT) { token = ''; }
    if (!token) return { publicados: 0, nota: 'sin token CJ' };
    let publicados = 0, nota = '', ultimaKw = '', paginas = 0;
    /* [V9.4] varias páginas por tanda hasta llenar FL_MAX_POR_TANDA (100).
       Techo de páginas por seguridad y las MISMAS señales de paro de siempre:
       vueltas máximas sobre las palabras o FL_KW.length páginas secas seguidas. */
    while (est.CJ + publicados < FL_OBJETIVO && publicados < FL_MAX_POR_TANDA &&
           paginas < FL_MAX_PAGINAS_TANDA && !est.paradoCJ) {
        const kw = FL_KW[est.iCJ % FL_KW.length];
        const pageNum = 1 + Math.floor(est.iCJ / FL_KW.length);
        ultimaKw = kw;
        let publicadosPagina = 0;
    try {
        const r = await fetch(`${CJ_API_URL}/product/list?productNameEn=${encodeURIComponent(kw)}&minPrice=${FL_COSTO_USD_MIN}&maxPrice=${FL_COSTO_USD_MAX}&pageNum=${pageNum}&pageSize=40`, { headers: { 'CJ-Access-Token': token } });
        /* [V9.5] CJ caido (502/5xx) NO cuenta como pagina seca ni consume palabra */
        if (!r.ok) { nota = 'CJ_FALLA:HTTP ' + r.status; break; }
        const d = await r.json();
        const lista = (d && d.code === 200 && d.data && Array.isArray(d.data.list)) ? d.data.list : [];
        if (!lista.length) nota = 'sin resultados';
        for (const p of lista) {
            if (est.CJ + publicados >= FL_OBJETIVO) break;
            if (publicados >= FL_MAX_POR_TANDA) break;
            /* [SKUFIX v9.1] el listado de CJ trae productSku/pid, NO sku/vid */
            const pidL = String(p.pid || '').trim();
            const skuL = String(p.productSku || p.sku || '').trim();
            if (!pidL && !skuL) continue;
            if (hashes.has(hashRefPid('CJ' + (pidL || skuL)))) continue;
            /* [V9.5 SOLO-JUGUETES] el nombre no cuesta NI UNA llamada y decide
               todo: si no es juguete de niños, ni se consulta variante ni envío */
            if (!flEsJugueteNinos(String(p.productNameEn || p.productName || ''))) continue;
            let variantes = [], sku = skuL, precioUsd = 0, vidDef = '';
            if (pidL) {
                try {
                    const qRes = await fetch(`${CJ_API_URL}/product/query?pid=${encodeURIComponent(pidL)}`, { headers: { 'CJ-Access-Token': token } });
                    const qData = await qRes.json();
                    const vs = ((qData.data || {}).variants || []);
                    variantes = vs.slice(0, 40).filter(v => v.vid).map(v => ({
                        vid: v.vid, sku: v.variantSku || '', key: v.variantKey || '',
                        precio: parseFloat(v.variantSellPrice) || 0
                    }));
                    const ele = (sku && variantes.find(c => c.sku === sku)) || variantes[0];
                    if (!ele || !(ele.precio > 0)) continue;
                    vidDef = ele.vid;
                    precioUsd = ele.precio;   /* el costo que de verdad se va a pedir */
                    if (!sku) sku = ele.sku || String(ele.vid);
                } catch (eV) { continue; }
            }
            if (!sku || !(precioUsd > 0)) continue;
            if (precioUsd < FL_COSTO_USD_MIN || precioUsd > FL_COSTO_USD_MAX) continue;
            if (hashes.has('SKU:' + sku)) continue;
            if (await skuYaExiste(sku)) { hashes.add('SKU:' + sku); continue; }
            /* envío REAL a México: la fórmula del dueño lo cobra DENTRO del precio */
            const fr = await flEnvioUsd(vidDef);
            if (!fr) continue;
            if (fr.usd > FL_ENVIO_USD_MAX) continue;
            const precio = await flPrecioMxn(precioUsd, fr.usd);
            if (!(precio > 0 && precio < FL_PRECIO_MAX)) continue;
            const nombre = String(p.productNameEn || p.productName || '').trim();
            if (!nombre) continue;
            const nl = flashLimpiaNombre(nombre);
            if (!nl || nombres.has(nl)) continue;
            /* [V9.5 SOLO-JUGUETES] doble verificación antes de publicar */
            if (!flEsJugueteNinos(nombre)) continue;
            const img = String(p.productImage || '');
            if (!/^https:/.test(img) || /placehold|picsum|noimage/i.test(img)) continue;
            const tasaAhora = await cjTasaUsdMxn();
            const productoFinal = {
                sku,
                /* [IA-TEXTOS v9.8] nombre en espanol + descripcion ES de juguetes */
                nombre: (flashNombreEs(nombre) || nombre).slice(0, 90),
                descripcion: flashDescripcionEs(nombre, 'Juguetes'),
                categoria: 'Juguetes',
                precioFinal: precio,
                precioOriginal: redondeo99(precio * 1.13),
                precio6: redondeo99(precio * 6 * 0.9),
                descuento: 12,
                stock: parseInt(p.inventory, 10) > 0 ? parseInt(p.inventory, 10) : 50,
                tipo: 'ForeverLand',
                rating: 0,
                imagenes: [img],
                proveedor: 'Bonü',
                refHash: hashRefPid('CJ' + (pidL || sku)),
                costoEnvio: Math.round(fr.usd * tasaAhora * 100) / 100,
                envioGratis: true,
                tasaIVA: 16,
                fechaAgregado: new Date().toISOString(),
                /* [FLASH-MARGEN50 v9.3] ForeverLand usa la fórmula del dueño (con su
                   ÷0.95 que financia el cashback): se comporta como los productos
                   normales de la tienda (cashback base y regalito BonüGift) */
                cashbackPromo: 5,
                regalo: true,
                pctBonuGift: 20,
                foreverFuente: 'CJ',
                textoAuto: true   /* [IA-TEXTOS] la IA del agente lo reescribe mejor despues */
            };
            const docRef = await firestore.collection('productos').add(productoFinal);
            await firestore.collection('productos_priv').doc(docRef.id).set({
                cjPid: pidL,
                cjVidDefault: vidDef,
                cjVariantes: variantes,
                cjMapeo: vidDef ? 'auto' : 'sin-sku',
                cjSku: sku,
                skuPub: sku,
                nombrePriv: nombre.slice(0, 90),
                fechaPriv: new Date().toISOString()
            }, { merge: true });
            hashes.add(hashRefPid('CJ' + (pidL || sku)));
            hashes.add('SKU:' + sku);
            nombres.add(nl);
            publicados++;
            publicadosPagina++;
        }
    } catch (eCJ) {
        nota = String(eCJ.message || eCJ).slice(0, 90);
        if (/RESOURCE_EXHAUSTED|Quota|exhausted/i.test(nota)) nota = 'CUOTA_FIREBASE:' + nota;
    }
    /* [V9.5] cuota de Firebase agotada NO es que CJ se haya secado: no cuenta
       como seco, no avanza la palabra y no marca parado. El ping de vida ya
       pausa 30 minutos; cuando la cuota regresa, sigue donde se quedó. */
    if (/^CUOTA_FIREBASE/.test(nota)) break;
    paginas++;
    est.iCJ++;
    if (est.iCJ % FL_KW.length === 0) {
        est.vueltasCJ++;
        if (est.vueltasCJ > FL_VUELTAS_MAX) est.paradoCJ = true;
    }
    if (!publicadosPagina) est.secosCJ++; else est.secosCJ = 0;
    if (est.secosCJ >= FL_KW.length) est.paradoCJ = true;
    } /* fin del while de páginas [V9.4] */
    return { publicados, kw: ultimaKw, nota };
}

/* Cuenta REAL de ForeverLand en la tienda */
async function flConteoReal() {
    const q = await firestore.collection('productos').where('tipo', '==', 'ForeverLand').get();
    let cj = 0, caros = 0;
    q.forEach(d => {
        const v = d.data() || {};
        if ((parseFloat(v.precioFinal) || 0) >= FL_PRECIO_MAX) { caros++; return; }
        cj++;
    });
    return { CJ: cj, caros, total: cj };
}

/* Orquestador de tanda ForeverLand (misma mecánica que flashTanda) */
async function flTanda() {
    if (flEnMarcha) return { success: false, enMarcha: true, error: 'ya hay una tanda corriendo' };
    if (!firestore) return { success: false, error: 'Firestore no disponible' };
    flEnMarcha = true;
    const t0 = Date.now();
    try {
        const est = await flLeeEstado();
        /* la verdad siempre es lo que hay en Firestore */
        try {
            const real = await flConteoReal();
            est.CJ = Math.max(est.CJ || 0, real.CJ);
        } catch (eR) { /* sigue con el avance guardado */ }
        const hashes = new Set(est.hashes);
        const nombres = new Set(est.nombres);
        if (!est.sembrado) {
            await flashUsadosDeLaTienda(hashes, nombres);
            est.sembrado = true;
        }
        const resCJ = await flTandaCJ(est, hashes, nombres);
        est.CJ = (est.CJ || 0) + (resCJ.publicados || 0);
        if (est.CJ >= FL_OBJETIVO) est.listo = true;
        est.hashes = [...hashes].slice(0, 3000);
        est.nombres = [...nombres].slice(0, 2000);
        est.ultimaTanda = new Date().toISOString();
        await flGuardaEstado(est);
        if (resCJ.publicados) invalidarCacheProductos();
        return {
            success: true,
            CJ: est.CJ, objetivo: FL_OBJETIVO,
            listo: !!est.listo, paradoCJ: !!est.paradoCJ,
            tandaCJ: resCJ.publicados, palabra: resCJ.kw,
            notas: [resCJ.nota].filter(Boolean),
            ms: Date.now() - t0
        };
    } catch (e) {
        console.error('[FOREVERLAND] error en tanda:', e.message);
        return { success: false, error: String(e.message || e).slice(0, 200) };
    } finally {
        flEnMarcha = false;
    }
}

/* Ping de vida de ForeverLand: si faltan juguetes y pasó la pausa, una tanda */
function flAutoPing() {
    if (!firestore || flEnMarcha) return;
    const ahora = Date.now();
    if (ahora - flUltimoIntento < FL_PAUSA_ENTRE_PINGS) return;
    flUltimoIntento = ahora;
    flLeeEstado().then(est => {
        /* [V9.4] la verdad es el CONTEO contra el objetivo nuevo (500): si v9.2
           ya había marcado listo con 100, el llenado se reanuda solo hasta 500 */
        if ((est.CJ || 0) >= FL_OBJETIVO) return;
        console.log('[FOREVERLAND] ping de vida: lanzo tanda (Juguetes ' + est.CJ + '/' + FL_OBJETIVO + ')');
        return flTanda();
    }).catch(eF => {
        if (/RESOURCE_EXHAUSTED|Quota|exhausted/i.test(String(eF && eF.message))) {
            flUltimoIntento = Date.now() + 30 * 60 * 1000;
            console.log('[FOREVERLAND] cuota de Firebase agotada: pauso 30 minutos');
        }
    });
}

/* Limpieza de ForeverLand viejos caros (regla [V9.4]: todo < $250) */
async function flLimpiezaViejos() {
    if (!firestore) return 0;
    const q = await firestore.collection('productos').where('tipo', '==', 'ForeverLand').get();
    const borrar = [];
    q.forEach(d => {
        const v = d.data() || {};
        if ((parseFloat(v.precioFinal) || 0) >= FL_PRECIO_MAX) borrar.push(d.id);
        /* [V9.5 SOLO-JUGUETES] fuera también los que no son juguetes de niños */
        else if (v.nombre && !flEsJugueteNinos(v.nombre)) borrar.push(d.id);
    });
    for (let i = 0; i < borrar.length; i += 400) {
        const batch = firestore.batch();
        borrar.slice(i, i + 400).forEach(id => batch.delete(firestore.collection('productos').doc(id)));
        await batch.commit();
    }
    return borrar.length;
}

/* Arranque ForeverLand: limpieza + primera tanda (40 s después de abrir) */
async function flArranque() {
    try {
        if (!firestore) return;
        const n = await flLimpiezaViejos();
        if (n) {
            console.log('[FOREVERLAND] limpieza de arranque: ' + n + ' ForeverLand con precio >= ' + FL_PRECIO_MAX + ' eliminados');
            invalidarCacheProductos();
        }
        const est = await flLeeEstado();
        /* [V9.5] self-heal: si una cuota agotada lo dejó marcado parado, al
           desplegar esta versión se le vuelve a dar oportunidad */
        if (est.paradoCJ) {
            est.paradoCJ = false; est.secosCJ = 0;
            await flGuardaEstado(est);
            console.log('[FOREVERLAND] arranque v9.5: parado reseteado');
        }
        if ((est.CJ || 0) < FL_OBJETIVO) {
            console.log('[FOREVERLAND] arranque: Juguetes ' + est.CJ + '/' + FL_OBJETIVO + ' -> primera tanda');
            await flTanda();
        }
    } catch (e) {
        console.log('[FOREVERLAND] arranque pendiente: ' + (e && e.message));
    }
}
setTimeout(() => { try { flArranque(); } catch (eFL) { /* silencioso */ } }, 40000);

/* Endpoints del dueño (x-clave) */
app.post('/admin-foreverland-tanda', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    res.json(await flTanda());
});

app.get('/admin-foreverland-estado', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const est = await flLeeEstado();
        const real = await flConteoReal();
        res.json({
            success: true,
            objetivo: FL_OBJETIVO,
            estado: { CJ: est.CJ, listo: est.listo, paradoCJ: est.paradoCJ, vueltasCJ: est.vueltasCJ, ultimaTanda: est.ultimaTanda },
            real,
            version: 'FOREVERLAND v9.5 2026-12-14'
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/admin-foreverland-rehacer', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const total = (req.body || {}).rehacer === 'total';
        let ids = [];
        if (total) {
            const q = await firestore.collection('productos').where('tipo', '==', 'ForeverLand').get();
            q.forEach(d => ids.push(d.id));
            for (let i = 0; i < ids.length; i += 400) {
                const batch = firestore.batch();
                ids.slice(i, i + 400).forEach(id => batch.delete(firestore.collection('productos').doc(id)));
                await batch.commit();
            }
        }
        await firestore.collection('config').doc(FL_DOC).set({
            CJ: 0, iCJ: 0, vueltasCJ: 0, secosCJ: 0, paradoCJ: false, listo: false, sembrado: false,
            hashes: [], nombres: [], fechaInicio: new Date().toISOString(), ultimaTanda: ''
        });
        res.json({ success: true, mensaje: 'avance reiniciado', foreverlandEliminados: total ? ids.length : 0 });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});
/* ========== [FOREVERLAND 2026-12-14] fin ========== */



/* ============================================================
   ========== [V8.8-FIXES 2026-12-14] CORRECCIONES DEL AGENTE ==========
   Pedido de Alberto (2026-12-13):
   1. rating REAL del proveedor (se saca de AliExpress cuando la app tenga
      permisos; mientras tanto quedan los campos listos).
   2. cada producto en su categoria oficial correcta.
   3. borrar duplicados (mismo nombre publicado dos veces).
   Todo por lote, con x-clave, NUNCA toca precios ni publica productos.
   ============================================================ */

const CATEGORIAS_V88 = new Set((CATEGORIAS || []).map(c => String(c).trim()));

/* PATCH por lote de rating / reviewCount / categoria (x-clave) */
app.post('/admin-productos-fix', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const items = Array.isArray((req.body || {}).items) ? (req.body || {}).items : [];
        if (!items.length || items.length > 250) return res.status(400).json({ success: false, error: 'items debe tener 1..250' });
        const resultados = [];
        for (const it of items) {
            const id = String(it.id || '').trim();
            if (!id) { resultados.push({ id: '', ok: false, error: 'sin id' }); continue; }
            const patch = {};
            if (it.rating !== undefined && it.rating !== null && it.rating !== '') {
                const r = Number(it.rating);
                if (!isFinite(r) || r < 0 || r > 5) { resultados.push({ id, ok: false, error: 'rating fuera de rango' }); continue; }
                patch.rating = Math.round(r * 10) / 10;
            }
            if (it.reviewCount !== undefined && it.reviewCount !== null && it.reviewCount !== '') {
                const rc = parseInt(it.reviewCount, 10);
                if (!isFinite(rc) || rc < 0) { resultados.push({ id, ok: false, error: 'reviewCount invalido' }); continue; }
                patch.reviewCount = rc;
            }
            if (it.categoria) {
                const cat = String(it.categoria).trim();
                if (!CATEGORIAS_V88.has(cat)) { resultados.push({ id, ok: false, error: 'categoria no oficial: ' + cat }); continue; }
                patch.categoria = cat;
            }
            if (it.ratingFuente) patch.ratingFuente = String(it.ratingFuente).slice(0, 60);
            if (it.fechaRating) patch.fechaRating = String(it.fechaRating).slice(0, 30);
            if (!Object.keys(patch).length) { resultados.push({ id, ok: false, error: 'sin campos utiles' }); continue; }
            try {
                patch.fechaActualizacion = new Date().toISOString();
                await firestore.collection('productos').doc(id).update(patch);
                resultados.push({ id, ok: true, campos: Object.keys(patch) });
            } catch (e) {
                resultados.push({ id, ok: false, error: String(e.message || e).slice(0, 120) });
            }
        }
        invalidarCacheProductos();
        const okN = resultados.filter(r => r.ok).length;
        res.json({ success: okN === resultados.length, actualizados: okN, fallidos: resultados.length - okN, resultados });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* ===== [IA-TEXTOS v9.8] Puente para el agente de textos (nombre ES + descripcion IA).
   GET  /admin-textos-ia/pendientes  -> lista productos con texto roto o por pulir.
   POST /admin-textos-ia             -> aplica {id, nombre, descripcion} en lote.
   Autenticacion: x-clave (misma del agente) o sesion admin. NO toca nada privado. */
const TEXTOS_EN_PALABRAS = { the: 1, for: 1, with: 1, and: 1, of: 1, to: 1, new: 1, hot: 1,
    usb: 1, mini: 1, portable: 1, wireless: 1, set: 1, pack: 1, case: 1, cover: 1, smart: 1,
    light: 1, lights: 1, kit: 1, women: 1, men: 1, kids: 1, pet: 1, phone: 1, watch: 1,
    bag: 1, shoes: 1, dress: 1, shirt: 1, hair: 1, face: 1, tool: 1, tools: 1, home: 1,
    kitchen: 1, toy: 1, toys: 1, lamp: 1, holder: 1, stand: 1, storage: 1, solar: 1,
    outdoor: 1, rechargeable: 1, digital: 1, bike: 1, makeup: 1, inch: 1, pcs: 1, colors: 1,
    size: 1, style: 1, gift: 1, waterproof: 1, stainless: 1, steel: 1, silicone: 1,
    electric: 1, automatic: 1, folding: 1, travel: 1, car: 1, baby: 1, bath: 1, dog: 1, cat: 1 };

function textoEsRoto(txt) {
    const t = String(txt || '');
    const limpio = t.toLowerCase().replace(/[^a-záéíóúñü ]/g, ' ');
    const palabras = limpio.split(/\s+/).filter(w => w.length > 2);
    if (!palabras.length) return true;
    const en = palabras.filter(w => TEXTOS_EN_PALABRAS[w]).length;
    const acentos = (limpio.match(/[áéíóúñü]/g) || []).length;
    return en >= 2 && acentos < 2 && (en / palabras.length) > 0.2;
}

app.get('/admin-textos-ia/pendientes', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const max = Math.min(parseInt(req.query.max, 10) || 400, 1000);
        const snap = await firestore.collection('productos').get();
        const pend = [];
        const BOILER = 'producto importado por bonu';
        snap.forEach(doc => {
            const d = doc.data() || {};
            const nombre = String(d.nombre || '');
            const desc = String(d.descripcion || '').trim();
            let motivo = '';
            if (!desc || desc.length < 40 || desc.toLowerCase().includes(BOILER)) motivo = 'desc-vacia';
            else if (textoEsRoto(desc)) motivo = 'desc-ingles';
            else if (desc.length < 600) motivo = 'desc-corta';
            if (!motivo && textoEsRoto(nombre)) motivo = 'nombre-ingles';
            if (!motivo && d.textoAuto === true) motivo = 'texto-auto';
            if (motivo) pend.push({ id: doc.id, nombre: nombre.slice(0, 90), categoria: String(d.categoria || ''),
                precio: Number(d.precioFinal) || 0, tipo: String(d.tipo || ''), motivo,
                /* [V9.9.6] material base: la IA usa ESTOS datos reales (incluido el texto
                   original de CJ con especificaciones) y no inventa datos que no estén. */
                desc: desc.slice(0, 1200) });
        });
        /* primero lo feo (vacio/ingles), luego lo que hay que detallar */
        const rango = { 'desc-vacia': 0, 'desc-ingles': 1, 'nombre-ingles': 2, 'texto-auto': 3, 'desc-corta': 4 };
        pend.sort((a, b) => (rango[a.motivo] || 9) - (rango[b.motivo] || 9));
        res.json({ success: true, total: pend.length, pendientes: pend.slice(0, max) });
    } catch (e) {
        const nota = String(e.message || e);
        res.status(500).json({ success: false, error: /Quota|RESOURCE_EXHAUSTED/i.test(nota) ? 'CUOTA_FIREBASE: ' + nota.slice(0, 80) : nota.slice(0, 140) });
    }
});

app.post('/admin-textos-ia', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const items = Array.isArray((req.body || {}).items) ? (req.body || {}).items : [];
        if (!items.length || items.length > 250) return res.status(400).json({ success: false, error: 'items debe tener 1..250' });
        const resultados = [];
        for (const it of items) {
            const id = String(it.id || '').trim();
            const nombre = String(it.nombre || '').trim().slice(0, 90);
            const desc = String(it.descripcion || '').trim().slice(0, 4000); /* [V9.9.6] antes 900: recortaba las descripciones detalladas de Alberto */
            if (!id || (!nombre && !desc)) { resultados.push({ id, ok: false, error: 'sin datos utiles' }); continue; }
            try {
                const patch = { textoAuto: false, fechaTextos: new Date().toISOString() };
                if (nombre) patch.nombre = nombre;
                if (desc) patch.descripcion = desc;
                await firestore.collection('productos').doc(id).update(patch);
                resultados.push({ id, ok: true });
            } catch (e) {
                resultados.push({ id, ok: false, error: String(e.message || e).slice(0, 100) });
            }
        }
        invalidarCacheProductos();
        const okN = resultados.filter(r => r.ok).length;
        res.json({ success: okN === resultados.length, actualizados: okN, fallidos: resultados.length - okN, resultados });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* DELETE por lote de duplicados (x-clave) */
app.post('/admin-dedupe-eliminar', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const ids = Array.isArray((req.body || {}).ids) ? (req.body || {}).ids.map(x => String(x).trim()).filter(Boolean) : [];
        if (!ids.length || ids.length > 150) return res.status(400).json({ success: false, error: 'ids debe tener 1..150' });
        const borrados = [], fallos = [];
        for (const id of ids) {
            try { await firestore.collection('productos').doc(id).delete(); borrados.push(id); }
            catch (e) { fallos.push({ id, error: String(e.message || e).slice(0, 100) }); }
        }
        invalidarCacheProductos();
        res.json({ success: fallos.length === 0, borrados: borrados.length, fallos });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/* Busca un item crudo de AE por las claves dadas (a cualquier profundidad) */
function aeExtraerEvaluacion(item) {
    const busca = (obj, nombres, prof = 0) => {
        if (!obj || typeof obj !== 'object' || prof > 8) return undefined;
        for (const n of nombres) {
            if (obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
        }
        for (const k of Object.keys(obj)) {
            const v = busca(obj[k], nombres, prof + 1);
            if (v !== undefined) return v;
        }
        return undefined;
    };
    return {
        score: busca(item, ['evaluation_score', 'evaluationScore', 'star_score', 'starRating', 'score']),
        count: busca(item, ['evaluation_count', 'evaluationCount', 'comment_count', 'review_count'])
    };
}

/* Rating REAL de AliExpress por titulo (x-clave).
   Si la app AE aun no tiene permisos, devuelve el error exacto del gateway
   para que Alberto sepa que permiso falta en el panel de AliExpress. */
app.post('/admin-ae-score', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!AE_KEY || !AE_SECRET) return res.status(500).json({ success: false, error: 'Credenciales AliExpress no configuradas en el servidor' });
        const token = await aeTokenFresco();
        if (!token) return res.status(500).json({ success: false, error: 'No hay token de AliExpress. Autoriza la app primero.' });
        const titulos = Array.isArray((req.body || {}).titulos) ? (req.body || {}).titulos : [];
        if (!titulos.length || titulos.length > 40) return res.status(400).json({ success: false, error: 'titulos debe tener 1..40' });
        const salir = [];
        for (const t of titulos) {
            const titulo = String(t.titulo || '').trim().slice(0, 90);
            if (!titulo) { salir.push({ id: t.id, ok: false, error: 'sin titulo' }); continue; }
            let itemsCrudos = null, metodoUsado = '', ultimoError = '';
            const metodos = AE_SEARCH_METODO_OK ? [AE_SEARCH_METODO_OK] : AE_SEARCH_METODOS;
            for (const metodo of metodos) {
                let data = null;
                try { data = await aeLlamar(metodo, aeParamsBusqueda(metodo, titulo, 1, 3)); }
                catch (eL) { ultimoError = metodo + ': ' + eL.message; continue; }
                const r = aeNodoRespuesta(data) || {};
                const er = r.error_response || (data && data.error_response) || null;
                if (er) {
                    ultimoError = metodo + ': ' + [er.code, er.msg, er.sub_msg].filter(Boolean).join(' ');
                    continue;
                }
                const arr = aeBuscarArregloItems(r.result || r) || [];
                if (arr.length) { itemsCrudos = arr; metodoUsado = metodo; break; }
            }
            if (!itemsCrudos) {
                salir.push({ id: t.id, ok: false, error: ultimoError || 'AE sin resultados' });
                continue;
            }
            const normaliza = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 2);
            const tituloW = new Set(normaliza(titulo));
            let mejor = null, mejorSim = 0;
            for (const it of itemsCrudos) {
                const nombre = String(it.productTitle || it.product_title || it.subject || it.title || '');
                const w = normaliza(nombre);
                const comunes = w.filter(x => tituloW.has(x)).length;
                const sim = tituloW.size ? comunes / Math.max(tituloW.size, w.length || 1) : 0;
                if (sim > mejorSim) { mejorSim = sim; mejor = it; }
            }
            if (!mejor || mejorSim < 0.34) {
                salir.push({ id: t.id, ok: false, error: 'sin match >= 0.34 (mejor ' + Math.round(mejorSim * 100) + '%)' });
                continue;
            }
            const ev = aeExtraerEvaluacion(mejor);
            salir.push({
                id: t.id, ok: true, match: Math.round(mejorSim * 100) / 100,
                score: ev.score === undefined ? null : Number(ev.score),
                count: ev.count === undefined ? null : parseInt(ev.count, 10) || null,
                metodo: metodoUsado,
                nombreMatch: String(mejor.productTitle || mejor.product_title || mejor.subject || '').slice(0, 90)
            });
        }
        res.json({ success: true, resultados: salir });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});
/* ========== [V8.8-FIXES 2026-12-14] fin ========== */


/* ========== MANEJO DE ERRORES ==========
   [V9.9.1 FIX 2026-12-15] El bloqueador 404 y el manejador de errores se
   movieron AL FINAL del archivo. En la v9.9 estaban aquí y dejaban SIN
   ACCESO a las rutas nuevas del llenador (/admin-categoria-estado y
   /admin-categoria-tanda) y a toda ruta registrada después de este punto. */

/* ========== ARRANQUE ========== */
server.listen(PORT, '0.0.0.0', () => {
    console.log('==================================================');
    console.log('✅ Bonü Backend v9.9.4 - PRODUCCIÓN COMPLETA (reportes WhatsApp + Fast Sales miércoles amarillos + llenador de categorías)');
    console.log(`📡 Puerto: ${PORT}`);
    console.log(`🌍 Entorno: ${NODE_ENV}`);
    console.log(`🔥 Firestore: ${firestore ? '✅ CONECTADO' : '❌ NO DISPONIBLE'}`);
    console.log(`📧 Email: ${emailConfigurado ? '✅' : '⚠️'}`);
    console.log(`💳 Stripe: ${stripe ? '✅' : '❌'}`);
    console.log(`💳 Mercado Pago: ${MERCADO_PAGO_ACCESS_TOKEN ? '✅' : '❌'}`);
    console.log(`💳 BonuPay: ${BONUPAY_ACCESS_TOKEN ? '✅' : '⚠️ Usando MP'}`);
    console.log(`💳 PayPal: ${PAYPAL_CLIENT_ID ? '✅' : '❌'}`);
    console.log(`📦 CJ: ${CJ_API_KEY ? '✅' : '❌'}`);
    console.log(`🌐 AliExpress: ${AE_KEY ? '✅' : '❌'}`);
    console.log(`📺 TVCmall: ${TVCMALL_API_KEY ? '✅' : '❌'}`);
    console.log(`☀️ SunSky: ${SUNSKY_API_KEY ? '✅' : '❌'}`);
    console.log('==================================================');
    console.log('📄 NOTA DE COMPRA PROFESIONAL ACTIVADA');
    console.log('🔌 WEBSOCKET ACTIVADO - Notificaciones en tiempo real');
    console.log('📊 DASHBOARD COMPLETO - Analytics y reportes');
    console.log('📋 AUDITORÍA - Log de actividades');
    console.log('💰 FINANZAS - Balance y reportes fiscales');
    console.log(`🏢 Bonü Marketplace - RFC: CAGJ791031159`);
    console.log(`📧 bonu.marketplace@gmail.com | 📞 322 270 0732`);
    console.log('==================================================');
    iniciarAutoreparador();
    setTimeout(() => { try { flashArranque(); } catch (eF) { /* silencioso */ } }, 25000);
    setTimeout(() => { try { categoriasArranque(); } catch (eC) { /* silencioso */ } }, 45000);
    setTimeout(() => { try { fastSalesArranque(); } catch (eFSa) { /* silencioso */ } }, 35000);
});

process.on('SIGTERM', () => {
    console.log('🛑 SIGTERM recibido. Cerrando servidor...');
    server.close(() => process.exit(0));
});

process.on('SIGINT', () => {
    console.log('🛑 SIGINT recibido. Cerrando servidor...');
    server.close(() => process.exit(0));
});

/* ========== [AUTOREPARADOR BONU 2026-11-13] inicio — anti-sleep + blindaje de proceso ==========
 * Problema diagnosticado 2026-11-13: Render FREE duerme el servicio tras ~15 min sin tráfico
 * y al despertar tarda 23-60 s (cold start). El cliente percibe que "la página se cae".
 * Solución en 2 capas:
 *  1) Auto-ping cada KEEP_ALIVE_MIN minutos a /api/status -> el servicio NUNCA se duerme.
 *  2) uncaughtException / unhandledRejection capturados -> un error ya no mata el proceso
 *     (si el proceso muere, Render lo reinicia dormido y vuelve el cold start).
 * Config opcional en Render: KEEP_ALIVE_URL (url propia) y KEEP_ALIVE_MIN (min 5).
 */
const AUTOREPARADOR = {
    url: (process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL || 'https://bonu-backend.onrender.com').replace(/\/+$/, ''),
    minutos: Math.max(5, parseInt(process.env.KEEP_ALIVE_MIN || '10', 10) || 10),
    timer: null,
    fallos: 0,
    exito: 0
};

function autoreparadorPing() {
    const t0 = Date.now();
    const reportar = (ok, detalle) => {
        if (ok) {
            AUTOREPARADOR.fallos = 0;
            AUTOREPARADOR.exito++;
            try { flashAutoPing(); } catch (eF) { /* silencioso */ }
            try { flAutoPing(); } catch (eFL) { /* silencioso */ }
            console.log(`[AUTOREPARADOR] ping OK en ${Date.now() - t0}ms (total #${AUTOREPARADOR.exito})`);
        } else {
            AUTOREPARADOR.fallos++;
            console.log(`[AUTOREPARADOR] ping FALLA #${AUTOREPARADOR.fallos}: ${detalle}`);
        }
    };
    try {
        if (typeof fetch === 'function') {
            fetch(`${AUTOREPARADOR.url}/api/status`, { method: 'GET' })
                .then(r => reportar(!!(r && r.status === 200), `HTTP ${r ? r.status : 'sin respuesta'}`))
                .catch(e => reportar(false, e && e.message ? e.message : 'error de red'));
        } else {
            const req = https.get(`${AUTOREPARADOR.url}/api/status`, (res) => {
                res.resume();
                reportar(res.statusCode === 200, `HTTP ${res.statusCode}`);
            });
            req.on('error', (e) => reportar(false, e.message));
            req.setTimeout(30000, () => req.destroy(new Error('timeout 30s')));
        }
    } catch (e) {
        reportar(false, e.message);
    }
}

function iniciarAutoreparador() {
    if (AUTOREPARADOR.timer) return;
    console.log(`[AUTOREPARADOR] ACTIVO - auto-ping cada ${AUTOREPARADOR.minutos} min a ${AUTOREPARADOR.url}/api/status (evita el sueño de Render y los cold starts)`);
    autoreparadorPing();
    AUTOREPARADOR.timer = setInterval(autoreparadorPing, AUTOREPARADOR.minutos * 60 * 1000);
}

process.on('uncaughtException', (err) => {
    console.error('[AUTOREPARADOR] uncaughtException capturado - el servidor SIGUE VIVO:', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (reason) => {
    console.error('[AUTOREPARADOR] unhandledRejection capturado - el servidor SIGUE VIVO:', reason && reason.stack ? reason.stack : reason);
});
/* ========== [AUTOREPARADOR BONU 2026-11-13] fin ========== */

/* ========== [V9.9 LLENADOR DE CATEGORIAS 2026-12-15] inicio ========== */
/* Pedido directo de Alberto (2026-12-15): TODAS las categorias de la tienda
   con menos de 100 productos deben llegar a 250-300 productos cada una.
   Motor: busqueda CJ + variantes + envio REAL a Mexico + LA FORMULA DEL DUEÑO
   (costo*2/0.95 + envio, redondeo .99 — la misma de ForeverLand) + nombre en
   espanol + descripcion ES (herencia v9.8) + dedupe contra TODO lo publicado.
   tipo: 'Categoria' -> el producto se ve en SU pagina de categoria, en la
   busqueda y en el catalogo, sin meterse en las secciones curadas. */

const CAT_META = 300;              /* meta de productos por categoria */
const CAT_TAM_MAX = 30;            /* maximo publicado por llamada (protege cuota y CJ) */
const CAT_PAGINAS_MAX = 6;         /* paginas CJ por llamada */
const CAT_COSTO_MIN_USD = 0.30;    /* piso anti-chatarra (el mismo de siempre) */
const CAT_COSTO_MAX_DEF = 25;      /* banda default de costo USD */
const CAT_PRECIO_MAX_DEF = 999;    /* techo default MXN */

/* bandas especiales para categorias caras (el resto usa la default) */
const CAT_BANDAS = {
    'Tablets y laptops': { costoMax: 120, precioMax: 9000 },
    'Consolas y videojuegos': { costoMax: 80, precioMax: 5500 },
    'Electrodomésticos': { costoMax: 60, precioMax: 3500 },
    'Muebles de casa': { costoMax: 80, precioMax: 4500 },
    'Equipo de gym': { costoMax: 60, precioMax: 3500 },
    'Accesorios para auto': { costoMax: 40, precioMax: 2200 },
    'Celulares y Accesorios': { costoMax: 45, precioMax: 2600 },
    'Herramientas': { costoMax: 40, precioMax: 2200 }
};

/* palabras EN de CJ por cada categoria de la tienda (40) */
const CAT_KW = {
    'Gadgets y bocinas': ['bluetooth speaker', 'mini projector', 'led strip light', 'wireless charger', 'smart ring gadget', 'portable fan'],
    'Ropa de mujer': ['women dress', 'women blouse', 'women pants', 'women skirt', 'women cardigan', 'women jumpsuit'],
    'Calzado de mujer': ['women sneakers', 'women sandals', 'women heels', 'women boots', 'women flats shoes'],
    'Ropa de hombre': ['men t-shirt', 'men polo shirt', 'men pants', 'men hoodie', 'men jacket', 'men casual shirt'],
    'Joyería y relojes': ['women watch', 'men quartz watch', 'pendant necklace', 'earrings jewelry', 'bracelet jewelry', 'ring jewelry'],
    'Belleza y maquillajes': ['lipstick makeup', 'eyeshadow palette', 'face mask skincare', 'makeup brush set', 'nail polish', 'makeup sponge'],
    'Accesorios para mascotas': ['pet toy', 'dog collar', 'cat bed', 'pet feeding bowl', 'dog leash', 'pet grooming brush'],
    'Calzado de hombre': ['men sneakers', 'men loafers', 'men boots', 'men sandals', 'men running shoes'],
    'Suplementos': ['protein shaker bottle', 'pill organizer', 'gym supplement bottle', 'vitamin case', 'fitness shaker'],
    'Electrodomésticos': ['air fryer', 'electric kettle', 'humidifier home', 'vacuum cleaner', 'coffee maker', 'blender kitchen'],
    'Tecnología': ['wireless earbuds', 'smart watch', 'power bank', 'bluetooth headphones', 'usb hub', 'phone gadgets'],
    'Salud': ['massage gun', 'neck massager', 'posture corrector', 'heating pad', 'blood pressure monitor'],
    'Consolas y videojuegos': ['game controller', 'gaming headset', 'switch accessories', 'gaming mouse', 'controller stand'],
    'Hogar y jardín': ['home organizer', 'garden tool set', 'plant pot', 'wall decor home', 'storage box home', 'watering can garden'],
    'Celulares y Accesorios': ['phone case', 'phone holder', 'screen protector', 'phone charger cable', 'phone stand', 'phone ring holder'],
    'Gadgets de cocina': ['vegetable chopper', 'silicone spatula set', 'kitchen scale', 'spice grinder', 'knife sharpener', 'kitchen gadget'],
    'Luces y lámparas': ['led desk lamp', 'night light', 'string lights', 'solar lamp garden', 'rgb light', 'wall lamp'],
    'Bolsas': ['women handbag', 'crossbody bag', 'backpack travel', 'tote bag', 'messenger bag', 'coin purse'],
    'Ropa de gym': ['gym leggings', 'sports bra', 'workout tank top', 'gym shorts men', 'tracksuit set'],
    'Tablets y laptops': ['tablet android', 'laptop stand', 'tablet case', 'laptop bag', 'stylus pen', 'mini pc'],
    'Peluches': ['plush toy', 'stuffed animal', 'plush pillow', 'teddy bear plush', 'plush doll cute'],
    'Papelería y oficina': ['notebook pen set', 'desk organizer', 'gel pens set', 'planner notebook', 'office desk supplies'],
    'Accesorios para auto': ['car phone holder', 'car charger', 'car seat organizer', 'car led light', 'dash cam', 'car steering wheel cover'],
    'Lentes y gorras': ['sunglasses men', 'sunglasses women', 'baseball cap', 'beanie hat', 'bucket hat', 'sports sunglasses'],
    'Fajas': ['waist trainer', 'body shaper', 'slimming belt', 'shapewear bodysuit'],
    'Accesorios para hombre': ['men wallet', 'men belt leather', 'men bracelet', 'tie clip set', 'men ring steel'],
    'Cremas faciales': ['face cream', 'facial serum', 'eye cream', 'moisturizer face', 'sleep mask skincare'],
    'General': ['hot gadgets', 'trending product', 'best seller home', 'novelty item', 'useful gadget'],
    'Equipo de gym': ['dumbbell set', 'resistance bands', 'yoga mat', 'ab roller', 'kettlebell', 'jump rope fitness'],
    'Ropa de niños': ['kids clothes', 'baby romper', 'kids t-shirt', 'children dress', 'kids pajamas'],
    'Herramientas': ['tool set', 'screwdriver kit', 'wrench set', 'drill bits set', 'measuring tape', 'multimeter digital'],
    'Blancos y almohadas': ['pillow case', 'bed sheet set', 'throw pillow', 'soft blanket', 'memory foam pillow'],
    'Perfumes': ['perfume for women', 'perfume for men', 'fragrance oil', 'perfume atomizer', 'roll on perfume'],
    'Lociones': ['body lotion', 'hand cream', 'body oil skincare', 'shea lotion'],
    'Cremas corporales': ['body cream', 'body butter', 'body scrub exfoliating', 'skin care set'],
    'Accesorios de mujer': ['women scarf', 'hair accessories clip', 'women belt', 'jewelry set women', 'hair scrunchies'],
    'Lentes': ['sunglasses', 'blue light glasses', 'reading glasses', 'eyeglasses frame'],
    'Muebles de casa': ['shoe rack', 'storage shelf', 'bookshelf home', 'folding table', 'computer desk home', 'chair cushion'],
    'Libros y cursos': ['journal notebook', 'sticker book', 'coloring book', 'comic book english'],
    'Juguetes': ['educational toy', 'toy car kids', 'building blocks', 'puzzle toy', 'fidget toy', 'plush toy kids']
};

function catBandas(categoria) {
    return CAT_BANDAS[categoria] || { costoMax: CAT_COSTO_MAX_DEF, precioMax: CAT_PRECIO_MAX_DEF };
}

/* conteo real + anti-duplicado con PRESUPUESTO DE LECTURAS [V9.9.2 2026-12-15].
   Firebase gratis da ~50,000 lecturas al dia. La v9.9.1 escaneaba TODO el
   catalogo en CADA tanda y lo quemaba (por eso la cuota se agoto). Ahora:
   UN escaneo combinado cada 12 horas alimenta conteos + anti-duplicado,
   y entre escaneos todo vive en memoria (+ cada producto publicado se
   agrega al set en el momento, cero lecturas extra). */
const CAT_CACHE = {
    TTL: 12 * 60 * 60 * 1000,          /* escaneo completo cada 12 horas */
    conteos: null,
    escaneoTs: 0,
    escaneando: false,
    hashes: new Set(),
    nombres: new Set()
};

async function catEscaneoCompleto() {
    const conteos = {};
    let last = null, leidos = 0;
    for (let i = 0; i < 150; i++) {
        let q = firestore.collection('productos').select('categoria', 'refHash', 'sku', 'nombre').limit(300);
        if (last) q = q.startAfter(last);
        const s = await q.get();
        if (s.empty) break;
        s.forEach(d => {
            const v = d.data() || {};
            const c = String(v.categoria || '').trim();
            if (c) conteos[c] = (conteos[c] || 0) + 1;
            if (v.refHash) CAT_CACHE.hashes.add(String(v.refHash));
            if (v.sku) CAT_CACHE.hashes.add('SKU:' + String(v.sku).slice(0, 40));
            const nl = flashLimpiaNombre(v.nombre);
            if (nl) CAT_CACHE.nombres.add(nl);
        });
        leidos += s.size;
        last = s.docs[s.docs.length - 1];
        if (s.size < 300) break;
    }
    CAT_CACHE.conteos = conteos;
    CAT_CACHE.escaneoTs = Date.now();
    console.log('[LLENADO-CATEGORIAS] escaneo completo: ' + leidos + ' productos leidos (valen por 12 horas)');
    return conteos;
}

async function catConteoReal() {
    if (CAT_CACHE.conteos && (Date.now() - CAT_CACHE.escaneoTs) < CAT_CACHE.TTL) return CAT_CACHE.conteos;
    if (CAT_CACHE.escaneando) {
        for (let i = 0; i < 12 && CAT_CACHE.escaneando; i++) await new Promise(r => setTimeout(r, 5000));
        if (CAT_CACHE.conteos) return CAT_CACHE.conteos;
    }
    CAT_CACHE.escaneando = true;
    try {
        return await catEscaneoCompleto();
    } catch (eE) {
        if (CAT_CACHE.conteos) {
            console.log('[LLENADO-CATEGORIAS] cuota no dejo escanear: uso el conteo que ya tenia en memoria');
            return CAT_CACHE.conteos;
        }
        throw eE;
    } finally { CAT_CACHE.escaneando = false; }
}

/* UNA tanda de llenado para UNA categoria: publica hasta CAT_TAM_MAX productos
   nuevos que cumplen la formula del dueño y la banda de la categoria. */
async function catTanda(categoria, meta, tam) {
    if (!firestore) return { ok: false, nota: 'Firestore no disponible' };
    categoria = String(categoria || '').trim();
    if (!categoria) return { ok: false, nota: 'falta categoria' };
    meta = Math.max(1, parseInt(meta) || CAT_META);
    tam = Math.min(CAT_TAM_MAX, Math.max(1, parseInt(tam) || 20));
    const bandas = catBandas(categoria);
    const kwList = CAT_KW[categoria] || CAT_KW['General'];
    const actuales0 = (await catConteoReal())[categoria] || 0;
    const falta0 = meta - actuales0;
    if (falta0 <= 0) return { ok: true, completo: true, categoria, actuales: actuales0, meta, publicados: 0, nota: 'meta alcanzada' };

    /* [V9.9.2] sets de anti-duplicado COMPARTIDOS en memoria (cero lecturas):
       lo publicado aqui mismo entra al instante y las siguientes tandas ya lo ven */
    const hashes = CAT_CACHE.hashes;
    const nombres = CAT_CACHE.nombres;

    let token = '';
    try { token = await getCJToken(); } catch (eT) { token = ''; }
    if (!token) return { ok: false, categoria, actuales: actuales0, nota: 'sin token CJ' };

    let publicados = 0, nota = '', paginas = 0, mostrados = [];
    const objetivo = Math.min(tam, falta0);
    for (let v = 0; v < kwList.length * 2 && paginas < CAT_PAGINAS_MAX && publicados < objetivo; v++) {
        const kw = kwList[(new Date().getDate() + v) % kwList.length];
        const pageNum = 1 + (v % 5);
        paginas++;
        try {
            const r = await fetch(`${CJ_API_URL}/product/list?productNameEn=${encodeURIComponent(kw)}&minPrice=${CAT_COSTO_MIN_USD}&maxPrice=${bandas.costoMax}&pageNum=${pageNum}&pageSize=40`, { headers: { 'CJ-Access-Token': token } });
            /* CJ caido NO consume la palabra: la proxima llamada reintenta */
            if (!r.ok) { nota = 'CJ_FALLA:HTTP ' + r.status; break; }
            const d = await r.json();
            const lista = (d && d.code === 200 && d.data && Array.isArray(d.data.list)) ? d.data.list : [];
            if (!lista.length && !nota) nota = 'sin resultados para ' + kw;
            for (const p of lista) {
                if (publicados >= objetivo) break;
                const pidL = String(p.pid || '').trim();
                const skuL = String(p.productSku || p.sku || '').trim();
                if (!pidL && !skuL) continue;
                if (hashes.has(hashRefPid('CJ' + (pidL || skuL)))) continue;
                let variantes = [], sku = skuL, precioUsd = parseFloat(p.sellPrice) || 0, vidDef = '';
                if (pidL) {
                    try {
                        const qRes = await fetch(`${CJ_API_URL}/product/query?pid=${encodeURIComponent(pidL)}`, { headers: { 'CJ-Access-Token': token } });
                        const qData = await qRes.json();
                        const vs = ((qData.data || {}).variants || []);
                        variantes = vs.slice(0, 40).filter(x => x.vid).map(x => ({
                            vid: x.vid, sku: x.variantSku || '', key: x.variantKey || '',
                            precio: parseFloat(x.variantSellPrice) || 0
                        }));
                        const ele = (sku && variantes.find(c => c.sku === sku)) || variantes[0];
                        if (!ele || !(ele.precio > 0)) continue;
                        vidDef = ele.vid;
                        precioUsd = ele.precio;   /* el costo de la variante que de verdad se pide */
                        if (!sku) sku = ele.sku || String(ele.vid);
                    } catch (eV) { continue; }
                }
                if (!sku) continue;
                if (hashes.has('SKU:' + sku)) continue;
                if (await skuYaExiste(sku)) { hashes.add('SKU:' + sku); continue; }
                if (!(precioUsd >= CAT_COSTO_MIN_USD && precioUsd <= bandas.costoMax)) continue;
                const nombre = String(p.productNameEn || p.productName || '').trim();
                if (!nombre) continue;
                const nl = flashLimpiaNombre(nombre);
                if (!nl || nombres.has(nl)) continue;
                const img = String(p.productImage || '');
                if (!/^https:/.test(img) || /placehold|picsum|noimage/i.test(img)) continue;
                /* envio REAL a Mexico (el costo del envio va DENTRO de la formula) */
                const fr = await flEnvioUsd(vidDef);
                if (!fr) continue;
                const precio = await flPrecioMxn(precioUsd, fr.usd);
                if (!(precio > 0 && precio <= bandas.precioMax)) continue;
                const desc = flashLimpiaHtml(p.productDescription).slice(0, 600) || nombre.slice(0, 240);
                const productoFinal = {
                    sku,
                    /* [IA-TEXTOS v9.8] nombre en espanol + descripcion ES, nada en ingles */
                    nombre: (flashNombreEs(nombre) || nombre).slice(0, 90),
                    descripcion: flashDescripcionEs(nombre, categoria),
                    categoria,
                    precioFinal: precio,
                    precioOriginal: Math.round(precio * 1.15 * 100) / 100,
                    descuento: 13,
                    stock: parseInt(p.inventory, 10) > 0 ? parseInt(p.inventory, 10) : 100,
                    tipo: 'Categoria',
                    rating: 0,
                    imagenes: [img],
                    proveedor: 'Bonü',
                    refHash: hashRefPid('CJ' + (p.pid || sku)),
                    costoEnvio: 0,
                    envioGratis: true,
                    tasaIVA: 16,
                    fechaAgregado: new Date().toISOString(),
                    cashbackPromo: 5,
                    regalo: true,
                    pctBonuGift: 20,
                    catFuente: 'CJ',
                    textoAuto: true    /* la IA del reparador los reescribe mejor despues */
                };
                const docRef = await firestore.collection('productos').add(productoFinal);
                await firestore.collection('productos_priv').doc(docRef.id).set({
                    cjPid: String(p.pid || ''), cjVidDefault: vidDef, cjVariantes: variantes,
                    cjMapeo: vidDef ? 'auto' : 'sin-sku', cjSku: sku, skuPub: sku,
                    nombrePriv: nombre.slice(0, 90), fechaPriv: new Date().toISOString()
                }, { merge: true });
                hashes.add(hashRefPid('CJ' + (p.pid || sku)));
                hashes.add('SKU:' + sku);
                nombres.add(nl);
                publicados++;
                if (mostrados.length < 6) mostrados.push(productoFinal.nombre);
            }
        } catch (eP) {
            nota = String(eP.message || eP).slice(0, 90);
            if (/RESOURCE_EXHAUSTED|Quota|exhausted/i.test(nota)) nota = 'CUOTA_FIREBASE:' + nota;
            break;
        }
    }
    const nuevoTotal = actuales0 + publicados;
    if (CAT_CACHE.conteos) CAT_CACHE.conteos[categoria] = nuevoTotal;   /* conteo vivo sin re-escanear */
    return { ok: true, categoria, publicados, actuales: actuales0, nuevoTotal, meta, falta: Math.max(0, meta - nuevoTotal), kwPaginas: paginas, nota, muestra: mostrados };
}

app.get('/admin-categoria-estado', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    try {
        if (!firestore) return res.status(500).json({ success: false, error: 'Firestore no disponible' });
        const conteos = await catConteoReal();
        const lista = Object.keys(CAT_KW).map(cat => {
            const actuales = conteos[cat] || 0;
            const b = catBandas(cat);
            return { categoria: cat, actuales, meta: CAT_META, falta: Math.max(0, CAT_META - actuales), llenarAuto: actuales < 100, precioMax: b.precioMax };
        }).sort((a, b) => a.actuales - b.actuales);
        const extra = Object.keys(conteos).filter(c => !CAT_KW[c]).map(c => ({ categoria: c, actuales: conteos[c], meta: CAT_META, falta: Math.max(0, CAT_META - conteos[c]), llenarAuto: conteos[c] < 100, precioMax: null }));
        res.json({ success: true, meta: CAT_META, version: 'CATEGORIAS v9.9.4 2026-12-15', auto: catAutoEstado(), categorias: lista, extra });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/admin-categoria-tanda', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    if (CAT_AUTO.enTanda) return res.status(429).json({ success: false, error: 'hay una tanda en proceso, espera unos segundos' });
    CAT_AUTO.enTanda = true;
    try {
        const r = await catTanda((req.body || {}).categoria, (req.body || {}).meta, (req.body || {}).tamano);
        invalidarCacheProductos();
        res.json(Object.assign({ success: !!r.ok }, r));
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    finally { CAT_AUTO.enTanda = false; }
});
/* ========== [V9.9 LLENADOR DE CATEGORIAS] fin ========== */

module.exports = { app, io, emitNewOrder, emitPaymentFailed, emitLowStock, emitNewVendor };/* ========== [AGENTE WHATSAPP BONU 2026-11-30] inicio ========== */
/* El agente de ventas atiende tu WhatsApp (el que escanees en /agente-qr),
   responde a los clientes, muestra productos con su precio BonüGift y te
   avisa a tu 644 cuando alguien pide hablar contigo. Si este archivo o sus
   librerías no estuvieran, el backend sigue funcionando normal. */
try {
    require('./agente-bonu.js')(app);
    console.log('[AGENTE BONU] cargado — rutas /agente-qr y /agente-estado activas');
} catch (e) {
    console.log('[AGENTE BONU] no se pudo cargar (el backend sigue normal):', e && e.message ? e.message : e);
}
/* ========== [AGENTE WHATSAPP BONU 2026-11-30] fin ========== */


/* ========== [V9.9.1 AUTOPILOTO DE LLENADO 2026-12-15] inicio ========== */
/* El LEEME de la v9.9 prometia llenado solo ("sin que hagas nada"). Este
   autopiloto lo cumple: cada 10 minutos llena UNA tanda de la categoria mas
   vacia, SOLO de las categorias con menos de 100 productos (lo que pidio
   Alberto), hasta 300 cada una. Si hay una tanda manual corriendo, espera.
   Cuota de Firebase agotada -> pausa 30 min. CJ caido -> pausa 15 min. */
const CAT_AUTO = { timer: null, enTanda: false, pausadaHasta: 0, ultima: '', hechas: 0, iniciado: false };

function catAutoEstado() {
    return {
        activo: !!CAT_AUTO.timer,
        enTanda: CAT_AUTO.enTanda,
        pausadaHasta: CAT_AUTO.pausadaHasta ? new Date(CAT_AUTO.pausadaHasta).toISOString() : '',
        ultima: CAT_AUTO.ultima,
        tandas: CAT_AUTO.hechas,
        cacheMin: CAT_CACHE.escaneoTs ? Math.round((Date.now() - CAT_CACHE.escaneoTs) / 60000) : -1,
        productosVistos: CAT_CACHE.hashes.size
    };
}

async function catAutoVuelta() {
    if (CAT_AUTO.enTanda) return;
    if (Date.now() < CAT_AUTO.pausadaHasta) return;
    if (!firestore) return;
    let conteos = {};
    try { conteos = await catConteoReal(); }
    catch (eC) {
        /* cuota de lecturas agotada y sin memoria previa: pauso 20 minutos */
        CAT_AUTO.pausadaHasta = Date.now() + 20 * 60 * 1000;
        console.log('[LLENADO-CATEGORIAS] no puedo leer el catalogo (cuota): pauso el autopiloto 20 minutos');
        reportarDueno('PAUSA-CUOTA', '⏸️ 🤖 Llenador de categorías pausado 20 min: cuota de Firebase agotada (se reanima sola)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
        return;
    }
    /* sonda barata de cuota (1 lectura): si la cuota sigue muerta, ni intento tanda */
    try { await firestore.collection('productos').select('categoria').limit(1).get(); }
    catch (eP) {
        CAT_AUTO.pausadaHasta = Date.now() + 20 * 60 * 1000;
        console.log('[LLENADO-CATEGORIAS] cuota de Firebase sin reanimarse: pauso el autopiloto 20 minutos');
        reportarDueno('PAUSA-CUOTA', '⏸️ 🤖 Llenador de categorías pausado 20 min: cuota de Firebase sin reanimarse (se reanima sola)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
        return;
    }
    /* Alberto (2026-12-15): llenar SOLO las categorias con menos de 100 productos, hasta 300 */
    const pendientes = Object.keys(CAT_KW)
        .map(c => ({ c, actuales: conteos[c] || 0, falta: CAT_META - (conteos[c] || 0) }))
        .filter(x => x.falta > 0 && x.actuales < 100)
        .sort((a, b) => b.falta - a.falta);
    if (!pendientes.length) {
        console.log('[LLENADO-CATEGORIAS] COMPLETO: todas las categorias con menos de 100 llegaron a ' + CAT_META + '. Autopiloto se apaga.');
        reportarDueno('COMPLETO-CAT', '🎉 ¡LISTO ALBERTO! Todas las categorías llegaron a ' + CAT_META + ' productos.\n🤖 El llenador automático se apaga solo.\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }), { importante: true });
        if (CAT_AUTO.timer) { clearInterval(CAT_AUTO.timer); CAT_AUTO.timer = null; }
        return;
    }
    const objetivo = pendientes[0];
    CAT_AUTO.enTanda = true;
    try {
        const r = await catTanda(objetivo.c, CAT_META, 22);
        CAT_AUTO.hechas++;
        CAT_AUTO.ultima = objetivo.c + ' +' + (r.publicados || 0) + ' -> ' + (r.nuevoTotal || (objetivo.actuales + (r.publicados || 0))) + '/' + CAT_META;
        console.log('[LLENADO-CATEGORIAS] tanda automatica: ' + CAT_AUTO.ultima);
        reportarDueno('TANDA-CAT', '🤖 Llenador de categorías\n📦 ' + CAT_AUTO.ultima + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
        const nota = String(r.nota || '');
        if (/CUOTA_FIREBASE|RESOURCE_EXHAUSTED/i.test(nota)) {
            CAT_AUTO.pausadaHasta = Date.now() + 30 * 60 * 1000;
            console.log('[LLENADO-CATEGORIAS] cuota de Firebase agotada: pauso el autopiloto 30 minutos');
            reportarDueno('PAUSA-CUOTA', '⏸️ 🤖 Llenador de categorías pausado 30 min: cuota de Firebase agotada (se reanima sola, ~2:00 am CDMX)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
        } else if (/CJ_FALLA|sin token CJ/i.test(nota)) {
            CAT_AUTO.pausadaHasta = Date.now() + 15 * 60 * 1000;
            console.log('[LLENADO-CATEGORIAS] CJ no respondio: pauso el autopiloto 15 minutos');
            reportarDueno('PAUSA-CJ', '⏸️ 🤖 Llenador de categorías pausado 15 min: CJ no respondió (reintenta solo)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
        }
    } catch (eT) {
        CAT_AUTO.pausadaHasta = Date.now() + 10 * 60 * 1000;
        console.log('[LLENADO-CATEGORIAS] error en tanda automatica, pauso 10 min:', eT && eT.message ? eT.message : eT);
        reportarDueno('PAUSA-ERROR', '⚠️ 🤖 Llenador de categorías: error en tanda, pauso 10 min y reintento solo\n• ' + String(eT && eT.message ? eT.message : eT).slice(0, 120) + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
    } finally {
        CAT_AUTO.enTanda = false;
    }
    try { invalidarCacheProductos(); } catch (eI) { /* silencioso */ }
}

function categoriasArranque() {
    if (CAT_AUTO.iniciado) return;
    CAT_AUTO.iniciado = true;
    if (!firestore) { console.log('[LLENADO-CATEGORIAS] arranque sin Firestore: el autopiloto queda apagado'); return; }
    console.log('[LLENADO-CATEGORIAS] autopiloto ACTIVO: cada 10 min lleno la categoria mas vacia (meta 300, solo las de menos de 100)');
    reportarDueno('ARRANQUE', '✅ Bonü en línea — v9.9.4 (reportes al WhatsApp del dueño)\n🤖 Llenador de categorías ACTIVO: meta 300 por categoría\n⚡ Fast Sales ACTIVO: meta 120 productos <$700, abre SOLO los miércoles\n📊 Te reporto cada tanda, pausa e hito + resumen diario 9:07 am\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }), { importante: true });
    repResumenDiario();
    CAT_AUTO.timer = setInterval(catAutoVuelta, 10 * 60 * 1000);
    setTimeout(catAutoVuelta, 60000);
}
/* ========== [V9.9.1 AUTOPILOTO DE LLENADO] fin ========== */



/* ========== [V9.9.3 FAST SALES - MIÉRCOLES AMARILLOS 2026-12-15] inicio ========== */
/* Pedido directo de Alberto (2026-12-15):
   - Sección exclusiva FAST SALES que SOLO abre los MIÉRCOLES (hora CDMX),
     desde el botón amarillo "Fast Sales" del header.
   - Exclusivamente: tecnología, gym, herramientas, gadgets, audífonos, ropa,
     calzados, celulares, bocinas, cosas para la casa, maquillajes, belleza,
     fajas, medias, calcetas, ropa interior H/M, carteras, bolsas de mujer,
     bolsas deportivas, planchas, secadoras y rizadoras de cabello, freidoras
     de aire, licuadoras, pantalones, pans deportivo H/M, ropa de niño y niña,
     accesorios de auto, belleza H/M, estantes y cosas de jardín.
   - SOLO productos que con LA FÓRMULA DEL DUEÑO
     (costo_mxn*2/0.95 + envio_mxn, redondeo .99) queden DEBAJO de $700 MXN.
   - Se muestran y se pueden comprar SOLO el miércoles (candado también en el
     checkout: fuera de miércoles el backend rechaza el pedido).
   Publicación: tipo 'FastSales' en la misma colección productos (misma mecánica
   del llenador de categorías), subcategoría de Alberto en fsCategoria. */

const FS_META = 120;             /* meta del estanque Fast Sales */
const FS_TAM_MAX = 16;           /* máximo publicado por tanda (cuida cuota y CJ) */
const FS_PAGINAS_MAX = 8;        /* páginas CJ por tanda */
const FS_PRECIO_MAX = 700;       /* regla de Alberto: TODO debajo de $700 MXN */
const FS_COSTO_USD_MIN = 0.30;   /* piso anti-chatarra de siempre */
const FS_COSTO_USD_MAX = 16.0;   /* techo de costo; el filtro REAL es la fórmula (< $700) */
const FS_DOC = 'fast_sales_estado';
const FS_PING_MIN = 30 * 60 * 1000;   /* el estanque se rellena cada 30 minutos */

/* subcategorías Fast Sales de Alberto -> categoria OFICIAL de la tienda + palabras EN de CJ */
const FS_KW = [
    { sub: 'Tecnología', cat: 'Tecnología', kw: ['wireless earbuds', 'smart watch', 'power bank', 'usb hub', 'phone gadgets'] },
    { sub: 'Audífonos', cat: 'Tecnología', kw: ['bluetooth headphones', 'earbuds charging case', 'gaming headset', 'earphones sport'] },
    { sub: 'Celulares y accesorios', cat: 'Celulares y Accesorios', kw: ['phone case', 'phone holder', 'screen protector', 'phone charger cable', 'phone ring holder'] },
    { sub: 'Gadgets', cat: 'Gadgets y bocinas', kw: ['mini projector', 'led strip light', 'wireless charger', 'smart ring gadget', 'portable fan'] },
    { sub: 'Bocinas', cat: 'Gadgets y bocinas', kw: ['bluetooth speaker', 'party speaker', 'soundbar speaker', 'mini speaker portable'] },
    { sub: 'Herramientas', cat: 'Herramientas', kw: ['tool set', 'screwdriver kit', 'drill bits set', 'multimeter digital', 'measuring tape'] },
    { sub: 'Gym', cat: 'Equipo de gym', kw: ['resistance bands', 'yoga mat', 'ab roller', 'jump rope fitness', 'kettlebell'] },
    { sub: 'Ropa de gym', cat: 'Ropa de gym', kw: ['gym leggings', 'sports bra', 'workout tank top', 'gym shorts men'] },
    { sub: 'Ropa de mujer', cat: 'Ropa de mujer', kw: ['women dress', 'women blouse', 'women skirt', 'women cardigan'] },
    { sub: 'Ropa de hombre', cat: 'Ropa de hombre', kw: ['men t-shirt', 'men polo shirt', 'men hoodie', 'men jacket'] },
    { sub: 'Pantalones', cat: 'Ropa de hombre', kw: ['men pants casual', 'women pants high waist', 'cargo pants men', 'women leggings pants'] },
    { sub: 'Pans deportivo', cat: 'Ropa de gym', kw: ['men sweatpants', 'women joggers pants', 'men shorts sports', 'tracksuit set'] },
    { sub: 'Ropa de niños', cat: 'Ropa de niños', kw: ['kids clothes', 'baby romper', 'children dress', 'kids t-shirt', 'kids pajamas'] },
    { sub: 'Calzados', cat: 'Calzado de hombre', kw: ['men sneakers', 'women sneakers', 'women sandals', 'men running shoes', 'women flats shoes'] },
    { sub: 'Ropa interior hombre', cat: 'Ropa de hombre', kw: ['men underwear', 'men boxers cotton', 'men briefs pack'] },
    { sub: 'Ropa interior mujer', cat: 'Ropa de mujer', kw: ['women underwear set', 'women bra set', 'women panties cotton'] },
    { sub: 'Medias y calcetas', cat: 'Accesorios para hombre', kw: ['men socks cotton', 'women socks cute', 'compression socks', 'ankle socks pack'] },
    { sub: 'Carteras y bolsas', cat: 'Bolsas', kw: ['women handbag', 'crossbody bag', 'clutch bag evening', 'women shoulder bag'] },
    { sub: 'Bolsas deportivas', cat: 'Bolsas', kw: ['gym bag', 'duffel bag sports', 'sports bag training', 'fitness bag women'] },
    { sub: 'Fajas', cat: 'Fajas', kw: ['waist trainer', 'body shaper', 'slimming belt', 'shapewear bodysuit'] },
    { sub: 'Maquillajes', cat: 'Belleza y maquillajes', kw: ['lipstick makeup', 'eyeshadow palette', 'makeup brush set', 'makeup sponge', 'nail polish'] },
    { sub: 'Belleza', cat: 'Belleza y maquillajes', kw: ['face cream', 'facial serum', 'nail kit manicure', 'beauty mirror led'] },
    { sub: 'Belleza hombre y mujer', cat: 'Belleza y maquillajes', kw: ['face mask skincare', 'beard trimmer men', 'men grooming kit', 'blackhead remover'] },
    { sub: 'Planchas de cabello', cat: 'Belleza y maquillajes', kw: ['hair straightener', 'flat iron hair', 'hair straightener brush'] },
    { sub: 'Secadoras de cabello', cat: 'Belleza y maquillajes', kw: ['hair dryer', 'blow dryer professional', 'hair dryer diffuser'] },
    { sub: 'Rizadoras de cabello', cat: 'Belleza y maquillajes', kw: ['hair curler', 'curling iron', 'automatic hair curler', 'hair waver curling'] },
    { sub: 'Freidoras de aire', cat: 'Electrodomésticos', kw: ['air fryer', 'air fryer oven', 'electric air fryer digital'] },
    { sub: 'Licuadoras', cat: 'Electrodomésticos', kw: ['blender kitchen', 'portable blender', 'juicer blender electric'] },
    { sub: 'Para la casa', cat: 'Hogar y jardín', kw: ['home organizer', 'storage box home', 'wall decor home', 'kitchen organizer rack'] },
    { sub: 'Estantes', cat: 'Muebles de casa', kw: ['storage shelf', 'bookshelf home', 'shoe rack', 'wall shelf floating'] },
    { sub: 'Jardín', cat: 'Hogar y jardín', kw: ['garden tool set', 'plant pot', 'watering can garden', 'solar lamp garden'] },
    { sub: 'Accesorios de auto', cat: 'Accesorios para auto', kw: ['car phone holder', 'car charger', 'car led light', 'dash cam', 'car seat organizer'] }
];

let fsEstado = { total: 0, i: 0, parado: false, enTanda: false, pausadaHasta: 0, ultima: '', iniciado: false, timer: null };

/* ¿qué día es HOY en CDMX? (0=domingo ... 3=miércoles) */
function fastSalesDiaCDMX() {
    try {
        const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', weekday: 'short' }).format(new Date());
        return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p);
    } catch (e) {
        return new Date(Date.now() - 6 * 3600 * 1000).getUTCDay();  /* CDMX = UTC-6 fijo */
    }
}
function fastSalesEsMiercoles() { return fastSalesDiaCDMX() === 3; }

async function fsLeeEstado() {
    try {
        const d = await firestore.collection('config').doc(FS_DOC).get();
        if (d.exists) {
            const v = d.data() || {};
            fsEstado.total = parseInt(v.total, 10) || 0;
            fsEstado.i = parseInt(v.i, 10) || 0;
            fsEstado.parado = v.parado === true;
        }
    } catch (e) { /* sin estado previo: arranca en cero */ }
}
async function fsGuardaEstado() {
    try {
        await firestore.collection('config').doc(FS_DOC).set({ total: fsEstado.total, i: fsEstado.i, parado: fsEstado.parado, actualizado: new Date().toISOString() }, { merge: true });
    } catch (e) { /* la siguiente tanda lo guarda */ }
}

/* UNA tanda Fast Sales: publica hasta FS_TAM_MAX productos NUEVOS que con la
   fórmula del dueño queden debajo de $700 MXN. Anti-duplicado COMPARTIDO con
   el llenador de categorías (CAT_CACHE: cero lecturas extra de Firebase). */
async function fsTanda(tam) {
    if (!firestore) return { ok: false, nota: 'Firestore no disponible' };
    tam = Math.min(FS_TAM_MAX, Math.max(1, parseInt(tam) || FS_TAM_MAX));
    await fsLeeEstado();
    if (fsEstado.total >= FS_META) return { ok: true, completo: true, total: fsEstado.total, publicados: 0, nota: 'estanque completo (' + FS_META + ')' };
    const hashes = CAT_CACHE.hashes;
    const nombres = CAT_CACHE.nombres;
    let token = '';
    try { token = await getCJToken(); } catch (eT) { token = ''; }
    if (!token) return { ok: false, total: fsEstado.total, nota: 'sin token CJ' };
    let publicados = 0, nota = '', paginas = 0, mostrados = [];
    for (let v = 0; v < FS_KW.length * 2 && paginas < FS_PAGINAS_MAX && publicados < tam && fsEstado.total + publicados < FS_META; v++) {
        const entrada = FS_KW[(fsEstado.i + v) % FS_KW.length];
        const kw = entrada.kw[(new Date().getDate() + v) % entrada.kw.length];
        const pageNum = 1 + (v % 4);
        paginas++;
        try {
            const r = await fetch(`${CJ_API_URL}/product/list?productNameEn=${encodeURIComponent(kw)}&minPrice=${FS_COSTO_USD_MIN}&maxPrice=${FS_COSTO_USD_MAX}&pageNum=${pageNum}&pageSize=40`, { headers: { 'CJ-Access-Token': token } });
            if (!r.ok) { nota = 'CJ_FALLA:HTTP ' + r.status; break; }
            const d = await r.json();
            const lista = (d && d.code === 200 && d.data && Array.isArray(d.data.list)) ? d.data.list : [];
            for (const p of lista) {
                if (publicados >= tam) break;
                if (fsEstado.total + publicados >= FS_META) break;
                const pidL = String(p.pid || '').trim();
                const skuL = String(p.productSku || p.sku || '').trim();
                if (!pidL && !skuL) continue;
                if (hashes.has(hashRefPid('CJ' + (pidL || skuL)))) continue;
                let variantes = [], sku = skuL, precioUsd = parseFloat(p.sellPrice) || 0, vidDef = '';
                if (pidL) {
                    try {
                        const qRes = await fetch(`${CJ_API_URL}/product/query?pid=${encodeURIComponent(pidL)}`, { headers: { 'CJ-Access-Token': token } });
                        const qData = await qRes.json();
                        const vs = ((qData.data || {}).variants || []);
                        variantes = vs.slice(0, 40).filter(x => x.vid).map(x => ({
                            vid: x.vid, sku: x.variantSku || '', key: x.variantKey || '',
                            precio: parseFloat(x.variantSellPrice) || 0
                        }));
                        const ele = (sku && variantes.find(c => c.sku === sku)) || variantes[0];
                        if (!ele || !(ele.precio > 0)) continue;
                        vidDef = ele.vid;
                        precioUsd = ele.precio;
                        if (!sku) sku = ele.sku || String(ele.vid);
                    } catch (eV) { continue; }
                }
                if (!sku) continue;
                if (hashes.has('SKU:' + sku)) continue;
                if (await skuYaExiste(sku)) { hashes.add('SKU:' + sku); continue; }
                if (!(precioUsd >= FS_COSTO_USD_MIN && precioUsd <= FS_COSTO_USD_MAX)) continue;
                const nombre = String(p.productNameEn || p.productName || '').trim();
                if (!nombre) continue;
                const nl = flashLimpiaNombre(nombre);
                if (!nl || nombres.has(nl)) continue;
                const img = String(p.productImage || '');
                if (!/^https:/.test(img) || /placehold|picsum|noimage/i.test(img)) continue;
                /* envío REAL a México (el costo del envío va DENTRO de la fórmula) */
                const fr = await flEnvioUsd(vidDef);
                if (!fr) continue;
                const precio = await flPrecioMxn(precioUsd, fr.usd);   /* LA FÓRMULA DEL DUEÑO */
                if (!(precio > 0 && precio < FS_PRECIO_MAX)) continue; /* SOLO debajo de $700 */
                const desc = flashLimpiaHtml(p.productDescription).slice(0, 600) || nombre.slice(0, 240);
                const productoFinal = {
                    sku,
                    /* nombre en español + descripcion ES (herencia v9.8) */
                    nombre: (flashNombreEs(nombre) || nombre).slice(0, 90),
                    descripcion: flashDescripcionEs(nombre, entrada.sub),
                    categoria: entrada.cat,          /* categoria OFICIAL de la tienda */
                    fsCategoria: entrada.sub,        /* subcategoría Fast Sales de Alberto */
                    precioFinal: precio,
                    precioOriginal: Math.round(precio * 1.15 * 100) / 100,
                    descuento: 13,
                    stock: parseInt(p.inventory, 10) > 0 ? parseInt(p.inventory, 10) : 100,
                    tipo: 'FastSales',
                    rating: 0,
                    imagenes: [img],
                    proveedor: 'Bonü',
                    refHash: hashRefPid('CJ' + (p.pid || sku)),
                    costoEnvio: 0,
                    envioGratis: true,
                    tasaIVA: 16,
                    fechaAgregado: new Date().toISOString(),
                    cashbackPromo: 5,
                    regalo: true,
                    pctBonuGift: 20,
                    fsFuente: 'CJ',
                    textoAuto: true
                };
                const docRef = await firestore.collection('productos').add(productoFinal);
                await firestore.collection('productos_priv').doc(docRef.id).set({
                    cjPid: String(p.pid || ''), cjVidDefault: vidDef, cjVariantes: variantes,
                    cjMapeo: vidDef ? 'auto' : 'sin-sku', cjSku: sku, skuPub: sku,
                    nombrePriv: nombre.slice(0, 90), fechaPriv: new Date().toISOString()
                }, { merge: true });
                hashes.add(hashRefPid('CJ' + (p.pid || sku)));
                hashes.add('SKU:' + sku);
                nombres.add(nl);
                publicados++;
                if (mostrados.length < 6) mostrados.push(productoFinal.nombre);
            }
        } catch (eP) {
            nota = String(eP.message || eP).slice(0, 90);
            if (/RESOURCE_EXHAUSTED|Quota|exhausted/i.test(nota)) nota = 'CUOTA_FIREBASE:' + nota;
            break;
        }
    }
    fsEstado.i += Math.max(1, paginas);
    fsEstado.total += publicados;
    await fsGuardaEstado();
    try { invalidarCacheProductos(); } catch (eI) { /* silencioso */ }
    return { ok: true, publicados, total: fsEstado.total, meta: FS_META, kwPaginas: paginas, nota, muestra: mostrados };
}

/* Autopiloto del estanque: cada 30 min rellena hasta la meta. Se apaga solo al
   completar. Cuota de Firebase muerta -> sonda barata y pausa 20 min (igual que
   el llenador de categorías). */
function fsAutoVuelta() {
    if (fsEstado.enTanda) return;
    if (Date.now() < fsEstado.pausadaHasta) return;
    if (!firestore) return;
    if (fsEstado.total >= FS_META) return;
    fsEstado.enTanda = true;
    (async () => {
        try {
            /* sonda barata de cuota (1 lectura): si la cuota sigue muerta, ni intento */
            try { await firestore.collection('productos').select('tipo').limit(1).get(); }
            catch (eP) {
                fsEstado.pausadaHasta = Date.now() + 20 * 60 * 1000;
                console.log('[FAST-SALES] cuota de Firebase sin reanimarse: pauso el estanque 20 minutos');
                reportarDueno('PAUSA-CUOTA-FS', '⏸️ ⚡ Fast Sales pausado 20 min: cuota de Firebase agotada (se reanima sola)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
                return;
            }
            const r = await fsTanda(FS_TAM_MAX);
            fsEstado.ultima = '+' + (r.publicados || 0) + ' -> ' + (r.total || 0) + '/' + FS_META;
            console.log('[FAST-SALES] tanda automatica: ' + fsEstado.ultima + (r.nota ? ' (' + r.nota + ')' : ''));
            reportarDueno('TANDA-FS', '⚡ Fast Sales (miércoles amarillos)\n🛒 ' + fsEstado.ultima + ' debajo de $700 MXN\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
            const nota = String(r.nota || '');
            if (/CUOTA_FIREBASE|RESOURCE_EXHAUSTED/i.test(nota)) {
                fsEstado.pausadaHasta = Date.now() + 30 * 60 * 1000;
                console.log('[FAST-SALES] cuota de Firebase agotada: pauso el estanque 30 minutos');
                reportarDueno('PAUSA-CUOTA-FS', '⏸️ ⚡ Fast Sales pausado 30 min: cuota de Firebase agotada (se reanima sola)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
            } else if (/CJ_FALLA|sin token CJ/i.test(nota)) {
                fsEstado.pausadaHasta = Date.now() + 20 * 60 * 1000;
                console.log('[FAST-SALES] CJ no respondio: pauso el estanque 20 minutos');
                reportarDueno('PAUSA-CJ-FS', '⏸️ ⚡ Fast Sales pausado 20 min: CJ no respondió (reintenta solo)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
            }
            if ((r.total || 0) >= FS_META){ console.log('[FAST-SALES] estanque completo (' + FS_META + ' productos debajo de $700): el relleno automatico se apaga. El miércoles la sección se abre sola.');
                reportarDueno('COMPLETO-FS', '🎉 ¡Fast Sales LISTO ALBERTO!\n⚡ ' + FS_META + ' productos debajo de $700 MXN esperando el miércoles\n🟡 Los Miércoles Amarillos abren solos (botón amarillo del header)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }), { importante: true }); }
        } catch (eT) {
            fsEstado.pausadaHasta = Date.now() + 10 * 60 * 1000;
            console.log('[FAST-SALES] error en tanda automatica, pauso 10 min:', eT && eT.message ? eT.message : eT);
            reportarDueno('PAUSA-ERROR-FS', '⚠️ ⚡ Fast Sales: error en tanda, pauso 10 min y reintento solo\n• ' + String(eT && eT.message ? eT.message : eT).slice(0, 120) + '\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
        } finally { fsEstado.enTanda = false; }
    })();
}

function fastSalesArranque() {
    if (fsEstado.iniciado) return;
    fsEstado.iniciado = true;
    if (!firestore) { console.log('[FAST-SALES] arranque sin Firestore: el estanque queda dormido'); return; }
    console.log('[FAST-SALES] MIÉRCOLES AMARILLOS activos: relleno el estanque hasta ' + FS_META + ' productos debajo de $700 MXN (la sección abre SOLO los miércoles)');
    repResumenDiario();
    (async () => { await fsLeeEstado(); })();
    fsEstado.timer = setInterval(fsAutoVuelta, FS_PING_MIN);
    setTimeout(fsAutoVuelta, 15000);
}

/* CANDADO PÚBLICO: la API entrega los Fast Sales SOLO el miércoles.
   Fuera de miércoles NO se lee Firestore (ni una lectura quemada). */
app.get('/fast-sales', async (req, res) => {
    const mier = fastSalesEsMiercoles();
    const meta = {
        success: true, abierto: mier, dia: fastSalesDiaCDMX(), tipo: 'FastSales',
        precioMax: FS_PRECIO_MAX,
        /* [V9.9.5] NUNCA exponer la fórmula en una ruta pública (lo pidió Alberto 2026-12-17):
           antes este meta traía el campo "formula" — cualquier cliente que abriera
           la API podía leerla. El cálculo queda SOLO dentro del servidor. */
        mensaje: mier ? 'MIÉRCOLES AMARILLOS: Fast Sales está ABIERTO hoy' : 'Fast Sales abre SOLO los miércoles (hora Ciudad de México)'
    };
    if (!mier || !firestore) { meta.productos = []; return res.json(meta); }
    try {
        const s = await firestore.collection('productos').where('tipo', '==', 'FastSales').limit(200).get();
        const lista = [];
        s.forEach(d => { const v = d.data() || {}; v.id = d.id; lista.push(typeof limpiarProductoPublico === 'function' ? limpiarProductoPublico(v) : v); });
        meta.productos = lista;
        meta.total = lista.length;
        res.json(meta);
    } catch (e) { meta.productos = []; meta.error = e.message; res.json(meta); }
});

/* Panel de Alberto: estado del estanque */
app.get('/admin-fast-sales-estado', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    await fsLeeEstado();
    res.json({
        success: true, version: 'FASTSALES v9.9.4 2026-12-15', esMiercoles: fastSalesEsMiercoles(),
        meta: FS_META, total: fsEstado.total, parado: fsEstado.parado, enTanda: fsEstado.enTanda,
        pausadaHasta: fsEstado.pausadaHasta ? new Date(fsEstado.pausadaHasta).toISOString() : '',
        ultima: fsEstado.ultima, precioMax: FS_PRECIO_MAX, subcategorias: FS_KW.map(x => x.sub)
    });
});
app.post('/admin-fast-sales-tanda', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    if (fsEstado.enTanda) return res.status(429).json({ success: false, error: 'hay una tanda Fast Sales en proceso, espera unos segundos' });
    fsEstado.enTanda = true;
    try {
        const r = await fsTanda((req.body || {}).tamano);
        invalidarCacheProductos();
        res.json(Object.assign({ success: !!r.ok }, r));
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    finally { fsEstado.enTanda = false; }
});
/* ========== [V9.9.3 FAST SALES - MIÉRCOLES AMARILLOS] fin ========== */


/* ========== [V9.9.5 GUARDIÁN 3EN1 2026-12-17] inicio ==========
   Pedido de Alberto (2026-12-17): 1) TODO producto en SU categoría (ninguno
   fuera, tampoco estacionado en 'General'), y que esto sea SIEMPRE así aunque
   se sigan subiendo productos; 2) todos los nombres en español; 3) todos los
   productos con descripción.
   Este guardián cumple el punto 1 al arranque y cada 6 horas: escanea el
   catálogo y mete a SU categoría a todo producto sin categoría, con categoría
   vieja o estacionado en 'General' (usa el clasificador de palabras que ya
   existía). Los que el clasificador no puede ubicar quedan listados en
   /admin-guardian-categorias para que la IA del agente los clasifique y los
   devuelva por /admin-productos-fix. Los puntos 2 y 3 (nombres en español y
   descripciones) los termina la IA del agente por el puente /admin-textos-ia
   (existe desde la v9.8): todo producto nuevo ya nace con plantilla ES y flag
   textoAuto=true, y la IA lo reescribe. */
const GUARDIAN = { enVuelta: false, pausadaHasta: 0, ultima: null, iniciado: false, timer: null };

async function guardianVuelta(origen) {
    if (!firestore) return { ok: false, nota: 'Firestore no disponible' };
    if (GUARDIAN.enVuelta) return { ok: false, nota: 'vuelta en proceso' };
    if (Date.now() < GUARDIAN.pausadaHasta) return { ok: false, nota: 'pausado hasta ' + new Date(GUARDIAN.pausadaHasta).toISOString() };
    GUARDIAN.enVuelta = true;
    try {
        /* 1 lectura por producto, SOLO los campos que clasifican (ahorra ancho) */
        let snap;
        try {
            snap = await firestore.collection('productos').select('nombre', 'descripcion', 'categoria').get();
        } catch (eQ) {
            if (/RESOURCE_EXHAUSTED|Quota/i.test(String((eQ && eQ.code) || eQ) + ' ' + String(eQ && eQ.message || eQ))) {
                GUARDIAN.pausadaHasta = Date.now() + 60 * 60 * 1000;
                console.log('[GUARDIAN] cuota de Firebase agotada: pauso 60 min');
                return { ok: false, nota: 'CUOTA_FIREBASE' };
            }
            throw eQ;
        }
        const oficiales = new Set(CATEGORIAS.map(c => String(c).trim()));
        const fixes = [];
        const general = [];
        let leidos = 0;
        snap.forEach(doc => {
            leidos++;
            const d = doc.data() || {};
            const catActual = String(d.categoria || '').trim();
            const rota = !catActual || !oficiales.has(catActual) || catActual === 'General';
            if (!rota) return;
            const nueva = normalizarCategoriaOficial(catActual, String(d.nombre || ''), String(d.descripcion || ''));
            if (!nueva || nueva === 'General' || nueva === catActual) {
                /* el clasificador no la pudo ubicar: queda para la IA del agente */
                general.push({ id: doc.id, nombre: String(d.nombre || '').slice(0, 90), categoria: catActual || '' });
                return;
            }
            fixes.push({ id: doc.id, categoria: nueva });
        });
        /* escribe en lotes de 350; si un lote truena por un doc borrado, cae a 1x1 */
        let corregidos = 0;
        for (let i = 0; i < fixes.length; i += 350) {
            const trozo = fixes.slice(i, i + 350);
            try {
                const batch = firestore.batch();
                trozo.forEach(f => batch.update(firestore.collection('productos').doc(f.id), {
                    categoria: f.categoria, fechaGuardian: new Date().toISOString()
                }));
                await batch.commit();
                corregidos += trozo.length;
            } catch (eB) {
                if (/RESOURCE_EXHAUSTED|Quota/i.test(String((eB && eB.code) || eB) + ' ' + String(eB && eB.message || eB))) {
                    GUARDIAN.pausadaHasta = Date.now() + 60 * 60 * 1000;
                    console.log('[GUARDIAN] cuota se agotó escribiendo: pauso 60 min');
                    break;
                }
                for (const f of trozo) {
                    try {
                        await firestore.collection('productos').doc(f.id).update({
                            categoria: f.categoria, fechaGuardian: new Date().toISOString()
                        });
                        corregidos++;
                    } catch (e2) { /* doc borrado en vuelo: se suelta */ }
                }
            }
        }
        try { invalidarCacheProductos(); } catch (eI) { /* silencioso */ }
        GUARDIAN.ultima = {
            cuando: new Date().toISOString(), origen: origen || 'auto', leidos,
            corregidos, quedanGeneral: general.length, quedanGeneralLista: general.slice(0, 600)
        };
        console.log('[GUARDIAN] vuelta ' + (origen || 'auto') + ': ' + leidos + ' leidos, ' + corregidos + ' corregidos, ' + general.length + ' quedan para IA');
        if (corregidos > 0) {
            reportarDueno('GUARDIAN-CAT', '🧹 Guardián de categorías Bonü\n✅ ' + corregidos + ' productos puestos en SU categoría (ninguno se queda fuera)\n🗓️ ' + new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }));
        }
        return Object.assign({ ok: true }, GUARDIAN.ultima);
    } catch (e) {
        return { ok: false, error: String((e && e.message) || e).slice(0, 160) };
    } finally { GUARDIAN.enVuelta = false; }
}

/* estado + lista de los que la IA del agente debe clasificar (x-clave).
   Si nunca ha corrido una vuelta, corre una en el momento (con candado). */
app.get('/admin-guardian-categorias', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    if (!GUARDIAN.ultima && !GUARDIAN.enVuelta && Date.now() >= GUARDIAN.pausadaHasta) {
        await guardianVuelta('get-primera');
    }
    const u = GUARDIAN.ultima || {};
    res.json({
        success: true, version: 'GUARDIAN-3EN1 v9.9.6 2026-12-20',
        enVuelta: GUARDIAN.enVuelta,
        pausadaHasta: GUARDIAN.pausadaHasta ? new Date(GUARDIAN.pausadaHasta).toISOString() : '',
        ultimaVuelta: u.cuando || '', origen: u.origen || '', leidos: u.leidos || 0,
        corregidos: u.corregidos || 0, quedanGeneral: u.quedanGeneral || 0,
        pendientesGeneral: (u.quedanGeneralLista || []).slice(0, 500)
    });
});
app.post('/admin-guardian-categorias', async (req, res) => {
    if (!flashClaveOk(req) && !(await esAdminReq(req))) return res.status(403).json({ success: false, error: 'No autorizado' });
    const r = await guardianVuelta('manual');
    res.json(Object.assign({ success: !!r.ok }, r));
});

function guardianArranque() {
    if (GUARDIAN.iniciado) return;
    GUARDIAN.iniciado = true;
    if (!firestore) { console.log('[GUARDIAN] arranque sin Firestore: queda dormido'); return; }
    console.log('[GUARDIAN] 3EN1 activo: categorías correctas al arranque y cada 6 horas; nombres/descripciones los termina la IA del agente por /admin-textos-ia');
    setTimeout(() => { guardianVuelta('arranque').catch(() => {}); }, 45000);
    GUARDIAN.timer = setInterval(() => { guardianVuelta('cada-6h').catch(() => {}); }, 6 * 3600 * 1000);
}
guardianArranque();
/* ========== [V9.9.5 GUARDIÁN 3EN1] fin ========== */


/* ========== MANEJO DE ERRORES (AL FINAL - fix v9.9.1) ========== */
app.use((req, res) => res.status(404).json({ error: 'Endpoint no encontrado' }));

app.use((err, req, res, next) => {
    console.error('❌ Error:', err.stack);
    res.status(500).json({
        success: false,
        error: NODE_ENV === 'production' ? 'Error interno del servidor' : err.message
    });
});
