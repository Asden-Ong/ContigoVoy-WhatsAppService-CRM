import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  downloadContentFromMessage,
  toBuffer,
} from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import fs from "fs";
import pino from "pino";
import { Boom } from "@hapi/boom";
import logger from "./logger.service.js";
import { WHATSAPP_CONFIG, TRIGGER_N8N_URL } from "../config/constants.js";

// Cache de la version de Baileys: evita pedirla por red en cada initialize()
let cachedBaileysVersion = null;
let cachedBaileysVersionAt = 0;

class WhatsAppService {
  constructor() {
    this.sock = null;
    this.currentQR = null;
    this.isReady = false;
    this.isInitializing = false;
    this.initializePromise = null;
    this.qrTimeout = null;
    this.eventEmitter = null;
    this.webhookUrl = null;
    this.receivedMessages = [];
    this.maxStoredMessages = 100;
    // Mapa en memoria para resolver LIDs a números de teléfono reales
    // Se pobla cuando se descubre la relación (ej: al recibir mensajes de números conocidos)
    this.lidToPhoneMap = new Map();
this.lastMessageTime = 0;
this.minDelayMs = 2000; // Pausa de 2 segundos entre mensajes
  }

  /**
   * Establece el emisor de eventos para Socket.IO
   */
  setEventEmitter(io) {
    this.eventEmitter = io;
  }

  /**
   * Emite evento de actualización de QR.
   *
   * Se manda SIEMPRE el estado completo con los campos de `data` encima: el
   * CRM reemplaza su estado entero con lo que llega en este evento, asi que
   * un payload parcial (solo connectionStatus + qrData, como se emitia antes)
   * le borraba el resto -- entre otras cosas, el numero de la sesion.
   */
  emitQRUpdate(data) {
    if (this.eventEmitter) {
      this.eventEmitter.emit("qr-update", { ...this.getStatus(), ...data });
    }
  }

  /**
   * Emite evento de mensaje entrante por Socket.IO
   */
  emitIncomingMessage(messageData) {
    if (this.eventEmitter) {
      this.eventEmitter.emit("incoming-message", messageData);
    }
  }
  /**
   * Emite evento de mensaje saliente por Socket.IO
   */

  emitOutgoingMessage(messageData) {
    if (this.eventEmitter) {
      this.eventEmitter.emit("outgoing-message", messageData);
    } else {
      console.warn("SOCKET.IO SIN EVENT EMITTER");
    }
  }

  /**
   * Envía mensaje entrante a webhook URL configurada
   */
  async sendToWebhook(messageData) {
    // Con CRM_URL (direccion interna de Docker) se usa esa: la URL publica que
    // registra el navegador falla desde el contenedor con "fetch failed".
    const crmUrl = (process.env.CRM_URL || "").replace(/\/+$/, "");
    const url = crmUrl ? `${crmUrl}/api/whatsapp/webhook` : this.webhookUrl;
    if (!url) return;

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // El webhook del CRM exige esta clave: sin ella cualquiera podia
          // inyectar mensajes falsos.
          "x-api-key": process.env.INTERNAL_API_KEY || "",
        },
        body: JSON.stringify(messageData),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const texto = await response.text().catch(() => "");
        logger.error("El CRM rechazo el webhook", {
          status: response.status,
          body: texto.slice(0, 300),
          messageId: messageData.messageId,
        });
      }
    } catch (error) {
      logger.error("Error al enviar webhook", { error: error.message, url });
    }
  }

  // NUEVO WEB HOOK PARA ENVIO A N8N

  async sendToN8n(messageData) {
    const url = TRIGGER_N8N_URL;

    if (!url) {
      logger.warn("TRIGGER_N8N_URL no está configurado");
      return;
    }
    // Solo enviar mensajes que tengan texto
    if (!messageData.text || !messageData.text.trim()) {
      return;
    }

    try {
      const payload = {
        event: "whatsapp_message",
        phone: messageData.resolvedPhone || null,
        jid: messageData.from,
        message: messageData.text.trim(),
        messageId: messageData.messageId,
        timestamp: messageData.timestamp,
        fromName: messageData.fromName || "Desconocido",
        isLid: messageData.isLid || false,
      };

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });

      // El cuerpo se lee UNA sola vez: es un stream y el segundo .text() sobre
      // la misma respuesta lanza "Body is unusable". Antes se leia aqui y otra
      // vez al construir el mensaje de error, asi que el fallo que se queria
      // reportar quedaba tapado por ese otro.
      const responseText = await response.text();

      if (!response.ok) {
        throw new Error(`n8n respondió ${response.status}: ${responseText}`);
      }

      logger.info("Mensaje reenviado a n8n", {
        messageId: messageData.messageId,
        jid: messageData.from,
      });
    } catch (error) {
      // Este catch estaba VACIO. Si n8n no respondia -- caido, URL mal, el
      // contenedor sin salida de red hacia ese dominio -- el bot simplemente
      // dejaba de contestar y no quedaba ni una linea en los logs. Se
      // diagnosticaba a ciegas.
      //
      // No se relanza a proposito: sendToN8n va dentro de un
      // Promise.allSettled junto al webhook del CRM, y que el bot falle no
      // puede impedir que el mensaje se guarde.
      logger.error("No se pudo reenviar el mensaje a n8n", {
        error: error.message,
        url,
        messageId: messageData.messageId,
      });
    }
  }

  /**
   * Almacena mensaje recibido en memoria
   */
  storeReceivedMessage(messageData) {
    this.receivedMessages.push(messageData);
    if (this.receivedMessages.length > this.maxStoredMessages) {
      this.receivedMessages.shift();
    }
  }

  /**
   * Configura URL del webhook para mensajes entrantes
   */
  setWebhookUrl(url) {
    this.webhookUrl = url;
    logger.info("Webhook URL configurada", { url });
  }

  /**
   * Obtiene mensajes recibidos recientes
   */
  getReceivedMessages(limit = 50) {
    return this.receivedMessages.slice(-limit);
  }

  /**
   * Obtiene la version de Baileys, usando cache de 24h para evitar
   * una petición de red en cada initialize() (esto sumaba latencia
   * cada vez que se pedía un QR nuevo o se reconectaba).
   */
  async getBaileysVersion() {
    const isCacheValid =
      cachedBaileysVersion &&
      Date.now() - cachedBaileysVersionAt <
        WHATSAPP_CONFIG.baileysVersionCacheMs;

    if (isCacheValid) {
      return cachedBaileysVersion;
    }

    try {
      const { version } = await fetchLatestBaileysVersion();
      cachedBaileysVersion = version;
      cachedBaileysVersionAt = Date.now();
      return version;
    } catch (error) {
      logger.warn(
        "No se pudo obtener la última versión de Baileys, usando cache/fallback",
        { error: error.message },
      );
      // Si falla la red pero ya teníamos una versión cacheada (aunque vencida), la reusamos
      // en vez de bloquear la inicialización del socket.
      if (cachedBaileysVersion) return cachedBaileysVersion;
      throw error;
    }
  }

  /**
   * Inicializa el cliente de WhatsApp
   */
  async initialize() {
    if (this.sock) {
      logger.warn("Cliente de WhatsApp ya existe, cancelando inicialización");
      return this.sock;
    }

    if (this.isInitializing && this.initializePromise) {
      logger.warn(
        "Inicialización de WhatsApp ya en curso, reutilizando promesa existente",
      );
      return this.initializePromise;
    }

    this.isInitializing = true;
    this.initializePromise = (async () => {
      try {
        // se crea la carpeta de autenticacion si no existe
        if (!fs.existsSync(WHATSAPP_CONFIG.authPath)) {
          fs.mkdirSync(WHATSAPP_CONFIG.authPath, { recursive: true });
        }

        const { state, saveCreds } = await useMultiFileAuthState(
          WHATSAPP_CONFIG.authPath,
        );

        const version = await this.getBaileysVersion(); // version cacheada (evita red en cada init)

        this.sock = makeWASocket({
          // socket de WhatsApp
          version,
          logger: pino({ level: "silent" }),
          printQRInTerminal: false,
          auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(
              state.keys,
              pino({ level: "silent" }),
            ),
          },
          browser: [WHATSAPP_CONFIG.sessionName, "Chrome", "120.0.0"],
          generateHighQualityLinkPreview: true,
          syncFullHistory: false,
          markOnlineOnConnect: false,
        });

        // se manejan las actualizaciones de conexión
        this.sock.ev.on("connection.update", async (update) => {
          await this.handleConnectionUpdate(update);
        });

        // se guarda las credenciales cuando cambien
        this.sock.ev.on("creds.update", saveCreds);

        // Escuchar mensajes entrantes
        this.sock.ev.on("messages.upsert", async (messageUpdate) => {
          await this.handleIncomingMessages(messageUpdate);
        });

        return this.sock;
      } catch (error) {
        logger.error("Error al inicializar WhatsApp", { error: error.message });
        throw error;
      } finally {
        this.isInitializing = false;
        this.initializePromise = null;
      }
    })();

    return this.initializePromise;
  }

  /**
   * Maneja actualizaciones de conexión
   */
  async handleConnectionUpdate(update) {
    const { connection, lastDisconnect, qr } = update;

    // Manejar QR
    if (qr) {
      await this.handleQR(qr);
    }

    // Manejar cambios de conexión
    if (connection === "close") {
      const shouldReconnect =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output.statusCode !==
            DisconnectReason.loggedOut
          : true;

      logger.warn("Conexión cerrada (esto pasa a veces)", {
        reason: lastDisconnect?.error?.message,
        shouldReconnect,
      });

      this.isReady = false;
      this.currentQR = null;

      this.emitQRUpdate({
        connectionStatus: "disconnected",
        qrData: null,
      });

      if (shouldReconnect) {
        logger.info("Reconectando...");
        this.sock = null;
        setTimeout(() => this.initialize(), 3000);
      } else {
        logger.info("Sesión cerrada por el usuario - Reiniciando servicio...");
        this.sock = null;

        if (fs.existsSync(WHATSAPP_CONFIG.authPath)) {
          try {
            const files = fs.readdirSync(WHATSAPP_CONFIG.authPath);
            for (const file of files) {
              const filePath = `${WHATSAPP_CONFIG.authPath}/${file}`;
              fs.rmSync(filePath, { recursive: true, force: true });
            }
          } catch (error) {
            logger.warn(
              "Error al eliminar contenido de auth_info, reintentando...",
              { error: error.message },
            );
            await new Promise((resolve) => setTimeout(resolve, 1000));

            const files = fs.readdirSync(WHATSAPP_CONFIG.authPath);
            for (const file of files) {
              const filePath = `${WHATSAPP_CONFIG.authPath}/${file}`;
              fs.rmSync(filePath, { recursive: true, force: true });
            }
          }
        }

        setTimeout(() => this.initialize(), 3000);
      }
    } else if (connection === "open") {
      logger.info("Cliente de WhatsApp listo");
      this.isReady = true;
      this.currentQR = null;
      clearTimeout(this.qrTimeout);

      this.emitQRUpdate({
        connectionStatus: "connected",
        qrData: null,
      });
    }
  }

  /**
   * Maneja la generación de QR
   */
  async handleQR(qr) {
    logger.info("Código QR generado - Escanea desde tu teléfono");

    try {
      this.currentQR = await QRCode.toDataURL(qr);

      clearTimeout(this.qrTimeout);
      this.qrTimeout = setTimeout(() => {
        if (!this.isReady) {
          this.currentQR = null;
        }
      }, WHATSAPP_CONFIG.qrTimeout);

      this.emitQRUpdate({
        qrData: {
          image: this.currentQR,
          // Antes esto decía 60000ms fijo, pero Baileys refresca el QR real
          // cada ~20s (ver WHATSAPP_CONFIG.qrDisplayDuration). Con 60s el
          // frontend mostraba un contador que no coincidía con la realidad.
          expiresAt: Date.now() + WHATSAPP_CONFIG.qrDisplayDuration,
          createdAt: new Date().toISOString(),
        },
        connectionStatus: "qr-ready",
      });
    } catch (error) {
      logger.error("Error al generar código QR", { error: error.message });
    }
  }

  /**
   * Verifica si un JID es un LID (Linked Identity)
   */
  isLid(jid) {
    return jid && jid.endsWith("@lid");
  }

  /**
   * Extrae el identificador base de un JID (antes del @)
   */
  extractJidBase(jid) {
    if (!jid) return "";
    return jid.split("@")[0];
  }

  /**
   * Resuelve un LID a un número de teléfono real usando el store de Baileys.
   * Si no se puede resolver, retorna null.
   */
  async resolveLidToPhone(lid) {
    if (!this.isReady || !this.sock) {
      return null;
    }

    // Primero verificar el mapa en memoria
    const lidBase = this.extractJidBase(lid);
    if (this.lidToPhoneMap.has(lidBase)) {
      return this.lidToPhoneMap.get(lidBase);
    }

    // Intentar resolver usando el store de contactos de Baileys
    try {
      const store = this.sock.store;
      const contacts = store?.contacts || {};
      const contactKeys = Object.keys(contacts);

      logger.info("Intentando resolver LID desde store", {
        lid,
        lidBase,
        storeExists: !!store,
        storeKeys: store ? Object.keys(store).join(", ") : "none",
        contactsInStore: contactKeys.length,
      });

      // Log de los primeros contactos del store para diagnosticar
      if (contactKeys.length > 0) {
        const sampleKeys = contactKeys.slice(0, 3);
        for (const key of sampleKeys) {
          const c = contacts[key];
          logger.info("Contacto en store", {
            key,
            jid: c.jid,
            lid: c.lid,
            name: c.name || c.notify,
            hasLid: !!c.lid,
            allKeys: Object.keys(c).join(", "),
          });
        }
      }

      // Buscar en los contactos por si hay una referencia cruzada
      for (const [jid, contact] of Object.entries(contacts)) {
        if (contact.lid === lidBase || jid.includes(lidBase)) {
          const phone = this.extractJidBase(jid);
          if (phone && !phone.includes("@")) {
            this.lidToPhoneMap.set(lidBase, phone);
            logger.info("LID resuelto a número desde store", { lid, phone });
            return phone;
          }
        }
      }
    } catch (error) {
      logger.warn("Error al resolver LID desde store", {
        error: error.message,
        lid,
      });
    }

    return null;
  }

  /**
   * Obtiene el JID correcto para enviar un mensaje.
   * Si el input es un LID (@lid), lo usa directamente (conserva la sesión LID).
   * Si es un JID @s.whatsapp.net, lo valida y retorna.
   * Si es solo dígitos, lo trata como número telefónico.
   */
  async getJidForSending(phoneOrLid) {
    if (!this.isReady || !this.sock) {
      throw new Error("WhatsApp no está conectado");
    }

    // Si es un LID (@lid), enviar directamente al LID para mantener sesión consistente
    if (this.isLid(phoneOrLid)) {
      logger.info("Usando LID directamente para envío", { lid: phoneOrLid });
      return phoneOrLid;
    }

    // Si es un JID @s.whatsapp.net, validar que exista
    if (phoneOrLid.includes("@s.whatsapp.net")) {
      const jid = await this.validateNumber(phoneOrLid);
      if (jid) return jid;
      return null;
    }

    // Es solo dígitos: número telefónico
    const numberId = phoneOrLid.replace(/\D/g, "");
    const jid = await this.validateNumber(`${numberId}@s.whatsapp.net`);
    if (jid) return jid;

    return null;
  }

  /**
   * Maneja mensajes entrantes de WhatsApp
   */
  async handleIncomingMessages(messageUpdate) {
    const { messages, type } = messageUpdate;

    // Solo procesar mensajes nuevos
    if (type !== "notify") return;

    for (const msg of messages) {
      // Ignorar mensajes propios
      if (msg.key.fromMe) continue;

      // Ignorar mensajes de grupos
      if (msg.key.remoteJid.includes("@g.us")) continue;

      // Ignorar canales de difusion y estados.
      //
      // Un "@newsletter" es un canal de WhatsApp (los de noticias, promociones,
      // etc.) y "status@broadcast" son los estados. A ninguno de los dos se les
      // puede responder: al intentarlo, send-message devuelve 404 "No se pudo
      // resolver el destinatario de WhatsApp".
      //
      // Sin este filtro cada publicacion de cada canal al que este suscrito el
      // numero entraba como si fuera un cliente: creaba contacto y conversacion
      // en el CRM, despertaba al chatbot y le gastaba tokens de IA para generar
      // una respuesta que no tenia a donde ir.
      if (
        msg.key.remoteJid.includes("@newsletter") ||
        msg.key.remoteJid.includes("@broadcast")
      ) {
        continue;
      }

      // Ignorar mensajes de sistema sin contenido visible (protocolo, claves de
      // cifrado, reacciones, o mensajes que no se pudieron descifrar). Entraban
      // como mensajes vacios y en el chat se veia un cuadro blanco con la hora.
      if (this.isSystemOnlyMessage(msg.message)) {
        logger.info("Mensaje de sistema ignorado", {
          remoteJid: msg.key.remoteJid,
          messageKeys: msg.message ? Object.keys(msg.message).join(", ") : "none",
        });
        continue;
      }

      try {
        const remoteJid = msg.key.remoteJid;
        const isLid = this.isLid(remoteJid);
        const jidBase = this.extractJidBase(remoteJid);

        // Log detallado del mensaje entrante para diagnosticar LIDs
        logger.info("Mensaje entrante raw", {
          remoteJid,
          isLid,
          jidBase,
          fromMe: msg.key.fromMe,
          participant: msg.key.participant,
          pushName: msg.pushName,
          senderPn: msg.key.senderPn || null,
          senderLid: msg.key.senderLid || null,
          messageKeys: msg.message
            ? Object.keys(msg.message).join(", ")
            : "none",
          keyKeys: Object.keys(msg.key).join(", "),
        });

        // Si es un LID, intentar resolver el número real para enviar al CRM
        let resolvedPhone = null;
        if (isLid) {
          // Intentar obtener el teléfono desde senderPn del key
          if (msg.key.senderPn) {
            const phone = msg.key.senderPn.replace(/\D/g, "");
            if (phone) {
              this.lidToPhoneMap.set(jidBase, phone);
              logger.info("LID mapeado desde senderPn del mensaje entrante", {
                lid: remoteJid,
                phone,
                senderPn: msg.key.senderPn,
              });
              resolvedPhone = phone;
            }
          }
          if (!resolvedPhone) {
            resolvedPhone = await this.resolveLidToPhone(remoteJid);
          }
        }

        // WhatsApp envuelve algunos mensajes (stickers animados/lottie, vista
        // unica, efimeros): el sticker real viene un nivel mas adentro. Se
        // desenvuelve para detectar el media; rawMessage conserva el original.
        const content = this.unwrapMessage(msg.message);
        const hasMedia = this.hasMedia(content);
        const mediaType = this.getMediaType(content);
        const mediaInfo = this.getMediaInfo(content);

        const messageData = {
          messageId: msg.key.id,
          from: remoteJid,
          fromName: msg.pushName || "Desconocido",
          timestamp: msg.messageTimestamp,
          text: this.extractMessageText(content),
          hasMedia,
          mediaType,
          mediaInfo,
          media: null,
          rawMessage: msg.message,
          receivedAt: new Date().toISOString(),
          // Campos adicionales para LIDs
          isLid,
          lidBase: isLid ? jidBase : null,
          resolvedPhone,
        };

        // Descargar media si existe
        if (hasMedia) {
          try {
            const mediaBuffer = await this.downloadMedia(msg);
            if (mediaBuffer) {
              const base64Data = mediaBuffer.toString("base64");
              messageData.media = {
                mimetype: mediaInfo?.mimetype || "application/octet-stream",
                data: base64Data,
                size: mediaBuffer.length,
                filename: mediaInfo?.fileName || null,
                caption: mediaInfo?.caption || null,
                width: mediaInfo?.width || null,
                height: mediaInfo?.height || null,
                seconds: mediaInfo?.seconds || null,
              };
              logger.info("Media descargado correctamente", {
                from: remoteJid,
                mediaType,
                mimetype: messageData.media.mimetype,
                size: messageData.media.size,
                filename: messageData.media.filename,
              });
            }
          } catch (mediaError) {
            logger.error("Error al descargar media del mensaje", {
              error: mediaError.message,
              messageId: msg.key.id,
              mediaType,
            });
          }
        }

        logger.info("Mensaje entrante recibido", {
          from: messageData.from,
          fromName: messageData.fromName,
          text: messageData.text,
          hasMedia: messageData.hasMedia,
          mediaType: messageData.mediaType,
          isLid,
          resolvedPhone,
        });

        // Almacenar en memoria
        this.storeReceivedMessage(messageData);

        // Emitir por Socket.IO
        this.emitIncomingMessage(messageData);

        await Promise.allSettled([
          // Webhook actual del CRM
          this.sendToWebhook(messageData),
          // Webhook de n8n
          this.sendToN8n(messageData),
        ]);
      } catch (error) {
        logger.error("Error al procesar mensaje entrante", {
          error: error.message,
          messageId: msg.key.id,
        });
      }
    }
  }

  /**
   * True si el mensaje no trae nada que mostrar en el chat: no hay contenido
   * (no se pudo descifrar) o todas sus claves son de sistema.
   */
  isSystemOnlyMessage(message) {
    if (!message) return true;
    const SYSTEM_KEYS = new Set([
      "protocolMessage",
      "senderKeyDistributionMessage",
      "reactionMessage",
      "encReactionMessage",
      "pollUpdateMessage",
      "keepInChatMessage",
      "messageContextInfo",
    ]);
    const keys = Object.keys(message);
    return keys.length === 0 || keys.every((k) => SYSTEM_KEYS.has(k));
  }

  /**
   * Desenvuelve los mensajes que WhatsApp envia dentro de otro (efimeros,
   * vista unica, documento con caption, sticker lottie/animado, editados).
   * Devuelve el contenido real; si no hay envoltorio, el mismo mensaje.
   */
  unwrapMessage(message) {
    let current = message;
    for (let i = 0; i < 5 && current; i++) {
      const inner =
        current.ephemeralMessage?.message ||
        current.viewOnceMessage?.message ||
        current.viewOnceMessageV2?.message ||
        current.viewOnceMessageV2Extension?.message ||
        current.documentWithCaptionMessage?.message ||
        current.lottieStickerMessage?.message ||
        current.editedMessage?.message;
      if (!inner) break;
      current = inner;
    }
    return current;
  }

  /**
   * Extrae el texto del mensaje
   */
  extractMessageText(message) {
    if (!message) return "";

    if (message.conversation) return message.conversation;
    if (message.extendedTextMessage?.text)
      return message.extendedTextMessage.text;
    if (message.imageMessage?.caption) return message.imageMessage.caption;
    if (message.videoMessage?.caption) return message.videoMessage.caption;
    if (message.documentMessage?.caption)
      return message.documentMessage.caption;

    return "";
  }

  /**
   * Verifica si el mensaje tiene media
   */
  hasMedia(message) {
    if (!message) return false;

    return !!(
      message.imageMessage ||
      message.videoMessage ||
      message.audioMessage ||
      message.documentMessage ||
      message.stickerMessage
    );
  }

  /**
   * Detecta el tipo de media del mensaje
   */
  getMediaType(message) {
    if (!message) return null;
    if (message.imageMessage) return "image";
    if (message.videoMessage) return "video";
    if (message.audioMessage) return "audio";
    if (message.documentMessage) return "document";
    if (message.stickerMessage) return "sticker";
    return null;
  }

  /**
   * Extrae metadata del media del mensaje
   */
  getMediaInfo(message) {
    if (!message) return null;

    const mediaType = this.getMediaType(message);
    if (!mediaType) return null;

    const mediaMessage = message[`${mediaType}Message`];
    if (!mediaMessage) return null;

    const info = {
      type: mediaType,
      mimetype: mediaMessage.mimetype || null,
      fileLength: mediaMessage.fileLength || null,
      fileName: mediaMessage.fileName || null,
      caption: mediaMessage.caption || null,
      seconds: mediaMessage.seconds || null,
      width: mediaMessage.width || null,
      height: mediaMessage.height || null,
      isViewOnce: mediaMessage.viewOnce || false,
    };

    return info;
  }

  /**
   * Descarga el contenido multimedia de un mensaje de WhatsApp
   */
  async downloadMedia(message) {
    if (!this.isReady || !this.sock) {
      throw new Error("WhatsApp no está conectado");
    }

    try {
      const msgContent = this.unwrapMessage(message.message);
      if (!msgContent) {
        throw new Error("El mensaje no tiene contenido");
      }

      const mediaType = this.getMediaType(msgContent);
      if (!mediaType) {
        throw new Error("El mensaje no contiene media");
      }

      const mediaMessage = msgContent[`${mediaType}Message`];
      if (!mediaMessage) {
        throw new Error(`No se encontró ${mediaType}Message en el contenido`);
      }

      const stream = await downloadContentFromMessage(mediaMessage, mediaType);
      const buffer = await toBuffer(stream);
      return buffer;
    } catch (error) {
      logger.error("Error al descargar media", { error: error.message });
      throw error;
    }
  }

  /**
   * Envía un mensaje de audio (notas de voz)
   */
  async sendAudio(jid, audioBuffer, mimetype = "audio/mpeg; codecs=opus") {
    if (!this.isReady || !this.sock) {
      throw new Error("WhatsApp no está conectado");
    }

    try {
      await this._enforceThrottle();
const result = await this.sock.sendMessage(jid, {
        audio: audioBuffer,
        mimetype,
        ptt: true,
      });

      logger.info("Audio enviado", { jid });
      return {
        success: true,
        messageId: result.key.id,
        chatId: jid,
        timestamp: result.messageTimestamp,
      };
    } catch (error) {
      logger.error("Error al enviar audio", { error: error.message, jid });
      throw error;
    }
  }

  /**
   * Envía un video
   */
  async sendVideo(jid, videoBuffer, caption = "", mimetype = "video/mp4") {
    if (!this.isReady || !this.sock) {
      throw new Error("WhatsApp no está conectado");
    }

    try {
      await this._enforceThrottle();
const result = await this.sock.sendMessage(jid, {
        video: videoBuffer,
        caption: caption || undefined,
        mimetype,
      });

      logger.info("Video enviado", { jid });
      return {
        success: true,
        messageId: result.key.id,
        chatId: jid,
        timestamp: result.messageTimestamp,
      };
    } catch (error) {
      logger.error("Error al enviar video", { error: error.message, jid });
      throw error;
    }
  }

  /**
   * Envía un documento/archivo
   */
  async sendDocument(jid, docBuffer, filename, mimetype = "application/pdf") {
    if (!this.isReady || !this.sock) {
      throw new Error("WhatsApp no está conectado");
    }

    try {
      await this._enforceThrottle();
const result = await this.sock.sendMessage(jid, {
        document: docBuffer,
        fileName: filename,
        mimetype,
      });

      logger.info("Documento enviado", { jid, filename });
      return {
        success: true,
        messageId: result.key.id,
        chatId: jid,
        timestamp: result.messageTimestamp,
      };
    } catch (error) {
      logger.error("Error al enviar documento", { error: error.message, jid });
      throw error;
    }
  }

  /**
   * Envía un sticker
   */
  async sendSticker(jid, stickerBuffer, mimetype = "image/webp") {
    if (!this.isReady || !this.sock) {
      throw new Error("WhatsApp no está conectado");
    }

    try {
      await this._enforceThrottle();
const result = await this.sock.sendMessage(jid, {
        sticker: stickerBuffer,
        mimetype,
      });

      logger.info("Sticker enviado", { jid });
      return {
        success: true,
        messageId: result.key.id,
        chatId: jid,
        timestamp: result.messageTimestamp,
      };
    } catch (error) {
      logger.error("Error al enviar sticker", { error: error.message, jid });
      throw error;
    }
  }

  /**
   * Valida si un número está registrado en WhatsApp
   */
  async validateNumber(numberId) {
    if (!this.isReady || !this.sock) {
      throw new Error("WhatsApp no está conectado");
    }

    try {
      const [result] = await this.sock.onWhatsApp(numberId);

      if (result && result.exists) {
        return result.jid;
      }

      return null;
    } catch (error) {
      logger.error("Error al validar número", {
        error: error.message,
        numberId,
      });
      return null;
    }
  }

  /**
   * Envía un mensaje de texto
   */
  async _enforceThrottle() {
  const now = Date.now();
  const timePassed = now - this.lastMessageTime;
  if (timePassed < this.minDelayMs) {
    const wait = this.minDelayMs - timePassed;
    logger.info(`[Throttling] Esperando ${wait}ms...`);
    await new Promise(resolve => setTimeout(resolve, wait));
  }
  this.lastMessageTime = Date.now();
}

async sendMessage(jid, text, options = {}) {
    if (!this.isReady || !this.sock) {
      throw new Error("WhatsApp no está conectado");
    }

    try {
      
await this._enforceThrottle();
const result = await this.sock.sendMessage(jid, { text });

      if (!result) {
        throw new Error("WhatsApp no devolvió información del mensaje enviado");
      }

      if (options.emitRealtime) {
        this.emitOutgoingMessage({
          messageId: result.key.id,
          jid,
          text,
          sender: "agent",
          senderName: "Xiomara",
          channel: "whatsapp",
          status: "sent",
          timestamp: new Date().toLocaleTimeString("es-PE", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          }),
        });
      }

      const isLidJid = this.isLid(jid);
      logger.info("Mensaje de texto enviado", {
        jid,
        isLid: isLidJid,
        messageId: result?.key?.id,
        timestamp: result?.messageTimestamp,
        status: result?.status,
      });

      return {
        success: true,
        messageId: result.key.id,
        chatId: jid,
        timestamp: result.messageTimestamp,
      };
    } catch (error) {
      logger.error("Error al enviar mensaje de texto", {
        error: error.message,
        jid,
      });
      throw error;
    }
  }

  /**
   * Envía una imagen con caption (texto)
   */
  async sendImage(jid, imageBuffer, caption = "", mimetype = null) {
    if (!this.isReady || !this.sock) {
      throw new Error("WhatsApp no está conectado");
    }

    try {
      let message = {};
      const isGif = mimetype === "image/gif";

      if (isGif) {
        // Para GIFs, usamos el formato de video con playback automático
        message = {
          video: imageBuffer,
          caption: caption || undefined,
          gifPlayback: true,
        };
      } else {
        // Para imágenes normales, volvemos a lo simple que funcionaba
        message = {
          image: imageBuffer,
          caption: caption || undefined,
        };
      }

      await this._enforceThrottle();
const result = await this.sock.sendMessage(jid, message);
      logger.info("Mensaje enviado con éxito", { jid, isGif });
      return {
        success: true,
        messageId: result.key.id,
        chatId: jid,
        timestamp: result.messageTimestamp,
      };
    } catch (error) {
      logger.error("Error al enviar imagen", { error: error.message, jid });
      throw error;
    }
  }

  /**
   * Reinicia la sesión de WhatsApp
   */
  async resetSession() {
    try {
      if (this.isInitializing) {
        throw new Error("Ya hay una operación en progreso");
      }

      this.isInitializing = true;

      await this.destroy(); // destruir recursos y cliente existente

      this.emitQRUpdate({
        connectionStatus: "disconnected",
        qrData: null,
      });

      // Esperar antes de eliminar archivos
      await new Promise((resolve) => setTimeout(resolve, 1000));

      if (fs.existsSync(WHATSAPP_CONFIG.authPath)) {
        try {
          const files = fs.readdirSync(WHATSAPP_CONFIG.authPath);
          for (const file of files) {
            const filePath = `${WHATSAPP_CONFIG.authPath}/${file}`;
            fs.rmSync(filePath, { recursive: true, force: true });
          }
        } catch (error) {
          logger.warn(
            "Error al eliminar contenido de auth_info, reintentando...",
            { error: error.message },
          );
          await new Promise((resolve) => setTimeout(resolve, 1000));

          const files = fs.readdirSync(WHATSAPP_CONFIG.authPath);
          for (const file of files) {
            const filePath = `${WHATSAPP_CONFIG.authPath}/${file}`;
            fs.rmSync(filePath, { recursive: true, force: true });
          }
        }
      }

      this.isInitializing = false;

      logger.info("Sesión reseteada exitosamente");

      // BUG encontrado: antes esto no volvía a llamar a initialize() en el
      // camino exitoso (solo lo hacía en el catch, si algo fallaba). Eso
      // dejaba el servicio sin socket y sin QR después de un reset,
      // y la web se quedaba en "Generando código..." para siempre porque
      // nunca llegaba un nuevo evento 'qr-update'.
      this.initialize().catch((error) => {
        logger.error("Error al reinicializar después de resetear sesión", {
          error: error.message,
        });
      });

      return true;
    } catch (error) {
      this.isInitializing = false;
      logger.error("Error al resetear sesión", { error: error.message });

      // Intentar inicializar
      try {
        await this.initialize();
      } catch (initError) {
        logger.error("Error al reinicializar después de fallo", {
          error: initError.message,
        });
      }

      throw error;
    }
  }

  /**
   * Destruye el cliente y limpia recursos
   */
  async destroy() {
    if (this.sock) {
      this.sock.ev.removeAllListeners();

      if (this.isReady) {
        // Hay una sesión autenticada de verdad: intentamos cerrarla
        // formalmente, pero con timeout, porque logout() espera un
        // ACK del servidor de WhatsApp que a veces no llega.
        try {
          await Promise.race([
            this.sock.logout(),
            new Promise((_, reject) =>
              setTimeout(
                () => reject(new Error("Timeout esperando ACK de logout")),
                WHATSAPP_CONFIG.logoutTimeoutMs,
              ),
            ),
          ]);
        } catch (error) {
          logger.warn(
            "No se pudo cerrar sesión limpiamente (logout), forzando cierre del socket",
            { error: error.message },
          );
        }
      } else {
        // Todavía estábamos en fase de QR (sin sesión autenticada):
        // no hay nada que "logout", así que solo cerramos el socket.
        // Antes esto igual llamaba a logout() y podía quedarse
        // esperando un ACK que nunca iba a llegar, retrasando
        // la generación del siguiente QR.
        logger.info("Cerrando socket sin sesión autenticada (solo fase de QR)");
      }

      try {
        this.sock.end(undefined);
      } catch (error) {
        logger.warn("Error al cerrar el socket", { error: error.message });
      }

      this.sock = null;
    }
    this.isReady = false;
    this.currentQR = null;
    this.initializePromise = null;
    clearTimeout(this.qrTimeout);
  }

  getSessionAccount() {
    if (!this.isReady || !this.sock?.user?.id) return null;

    const id = String(this.sock.user.id);

    return {
      id,
      phoneNumber: id.split("@")[0].split(":")[0].replace(/\D+/g, ""),
      name: this.sock.user.name || this.sock.user.verifiedName || null,
    };
  }

  /**
   * Obtiene el estado actual
   */
  getStatus() {
    const cuenta = this.getSessionAccount();

    return {
      isConnected: this.isReady,
      hasActiveQR: !!this.currentQR,
      qrData: this.currentQR
        ? {
            image: this.currentQR,
            expiresAt: Date.now() + WHATSAPP_CONFIG.qrDisplayDuration,
          }
        : null,
      connectionStatus: this.isReady
        ? "connected"
        : this.currentQR
          ? "qr-ready"
          : "disconnected",
      // Quien tiene la sesion abierta: el CRM lo muestra en la cabecera para
      // que el agente sepa a que numero consultar.
      user: cuenta,
      phoneNumber: cuenta?.phoneNumber || null,
    };
  }
}

export default new WhatsAppService();
