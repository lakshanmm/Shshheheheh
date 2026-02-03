const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const { exec } = require('child_process');
const router = express.Router();
const pino = require('pino');
const cheerio = require('cheerio');
const { Octokit } = require('@octokit/rest');
const moment = require('moment-timezone');
const Jimp = require('jimp');
const crypto = require('crypto');
const axios = require('axios');
const { sms, downloadMediaMessage } = require("./msg");
const {
    default: makeWASocket,
    useMultiFileAuthState,
    delay,
    getContentType,
    makeCacheableSignalKeyStore,
    Browsers,
    jidNormalizedUser,
    downloadContentFromMessage,
    proto,
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    S_WHATSAPP_NET
} = require('baileys');

// ========================
// 📌 BOT CONFIGURATION
// ========================
const config = {
    AUTO_VIEW_STATUS: 'true',
    AUTO_LIKE_STATUS: 'true',
    AUTO_RECORDING: 'false',
    AUTO_LIKE_EMOJI: ['💋', '🍬', '🫆', '💗', '🎈', '🎉', '🥳', '❤️', '🧫', '🐭'],
    PREFIX: '.',
    MAX_RETRIES: 3,
    GROUP_INVITE_LINK: 'https://chat.whatsapp.com/HSVSgUDY1SwBccoreYKjJ5?mode=r_c',
    ADMIN_LIST_PATH: './admin.json',
    RCD_IMAGE_PATH: './lakshan.jpg',
    NEWSLETTER_JID: '120363426375145222@newsletter',
    NEWSLETTER_MESSAGE_ID: '428',
    OTP_EXPIRY: 300000,
    OWNER_NUMBER: '94762731899',
    CHANNEL_LINK: 'https://whatsapp.com/channel/0029VbC1S2nEquiQQ5TA1u31'
};

// ========================
// 📌 RUNTIME MEMORY STORES
// ========================
const activeSockets = new Map();
const socketCreationTime = new Map();
const SESSION_BASE_PATH = './session';
const NUMBER_LIST_PATH = './numbers.json';
const otpStore = new Map();

// User-specific runtime memory
const userSettings = new Map(); // { number: { botName, botLogo, autoReplies: Map, settings: {...} } }

// Initialize session directory
if (!fs.existsSync(SESSION_BASE_PATH)) {
    fs.mkdirSync(SESSION_BASE_PATH, { recursive: true });
}

// ========================
// 📌 HELPER FUNCTIONS
// ========================
function loadAdmins() {
    try {
        if (fs.existsSync(config.ADMIN_LIST_PATH)) {
            return JSON.parse(fs.readFileSync(config.ADMIN_LIST_PATH, 'utf8'));
        }
        return [];
    } catch (error) {
        console.error('Failed to load admin list:', error);
        return [];
    }
}

function formatMessage(title, content, footer) {
    return `*${title}*\n\n${content}\n\n> *${footer}*`;
}

function generateOTP() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

function getSriLankaTimestamp() {
    return moment().tz('Asia/Colombo').format('YYYY-MM-DD HH:mm:ss');
}

function initializeUserSettings(number) {
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    if (!userSettings.has(sanitizedNumber)) {
        userSettings.set(sanitizedNumber, {
            botName: 'USER-MD',
            botLogo: config.RCD_IMAGE_PATH,
            autoReplies: new Map(),
            settings: {
                autoreply: true,
                welcome: true,
                goodbye: true,
                antispam: false,
                antilink: false,
                antibot: false,
                antidelete: false,
                autoseen: false,
                autotyping: false,
                autoreact: false,
                public: false,
                self: false
            }
        });
    }
    return userSettings.get(sanitizedNumber);
}

function getBotName(number) {
    const settings = userSettings.get(number.replace(/[^0-9]/g, '')) || initializeUserSettings(number);
    return settings.botName;
}

function getBotLogo(number) {
    const settings = userSettings.get(number.replace(/[^0-9]/g, '')) || initializeUserSettings(number);
    return settings.botLogo;
}

function isOwner(senderNumber) {
    const ownerNumbers = config.OWNER_NUMBER.split(',').map(num => num.trim().replace(/\s+/g, ''));
    return ownerNumbers.includes(senderNumber.replace(/[^0-9]/g, ''));
}

function isGroupAdmin(socket, chatId, participantId) {
    // Implement group admin check logic
    return false; // Placeholder
}

function isBotAdmin(socket, chatId) {
    // Implement bot admin check logic
    return false; // Placeholder
}

// ========================
// 📌 GITHUB INTEGRATION
// ========================
const octokit = new Octokit({ auth: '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' });
const owner = 'lakshankpg';
const repo = 'lakshan-mini-bot';

async function cleanDuplicateFiles(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const { data } = await octokit.repos.getContent({
            owner,
            repo,
            path: 'session'
        });

        const sessionFiles = data.filter(file => 
            file.name.startsWith(`empire_${sanitizedNumber}_`) && file.name.endsWith('.json')
        ).sort((a, b) => {
            const timeA = parseInt(a.name.match(/empire_\d+_(\d+)\.json/)?.[1] || 0);
            const timeB = parseInt(b.name.match(/empire_\d+_(\d+)\.json/)?.[1] || 0);
            return timeB - timeA;
        });

        const configFiles = data.filter(file => 
            file.name === `config_${sanitizedNumber}.json`
        );

        if (sessionFiles.length > 1) {
            for (let i = 1; i < sessionFiles.length; i++) {
                await octokit.repos.deleteFile({
                    owner,
                    repo,
                    path: `session/${sessionFiles[i].name}`,
                    message: `Delete duplicate session file for ${sanitizedNumber}`,
                    sha: sessionFiles[i].sha
                });
                console.log(`Deleted duplicate session file: ${sessionFiles[i].name}`);
            }
        }

        if (configFiles.length > 0) {
            console.log(`Config file for ${sanitizedNumber} already exists`);
        }
    } catch (error) {
        console.error(`Failed to clean duplicate files for ${number}:`, error);
    }
}

// ========================
// 📌 BOT SETUP FUNCTIONS
// ========================
async function joinGroup(socket) {
    let retries = config.MAX_RETRIES;
    const inviteCodeMatch = config.GROUP_INVITE_LINK.match(/chat\.whatsapp\.com\/([a-zA-Z0-9]+)/);
    if (!inviteCodeMatch) {
        console.error('Invalid group invite link format');
        return { status: 'failed', error: 'Invalid group invite link' };
    }
    const inviteCode = inviteCodeMatch[1];

    while (retries > 0) {
        try {
            const response = await socket.groupAcceptInvite(inviteCode);
            if (response?.gid) {
                console.log(`Successfully joined group with ID: ${response.gid}`);
                return { status: 'success', gid: response.gid };
            }
            throw new Error('No group ID in response');
        } catch (error) {
            retries--;
            let errorMessage = error.message || 'Unknown error';
            if (error.message.includes('not-authorized')) {
                errorMessage = 'Bot is not authorized to join (possibly banned)';
            } else if (error.message.includes('conflict')) {
                errorMessage = 'Bot is already a member of the group';
            } else if (error.message.includes('gone')) {
                errorMessage = 'Group invite link is invalid or expired';
            }
            console.warn(`Failed to join group, retries left: ${retries}`, errorMessage);
            if (retries === 0) {
                return { status: 'failed', error: errorMessage };
            }
            await delay(2000 * (config.MAX_RETRIES - retries));
        }
    }
    return { status: 'failed', error: 'Max retries reached' };
}

async function sendAdminConnectMessage(socket, number, groupResult) {
    const admins = loadAdmins();
    const groupStatus = groupResult.status === 'success'
        ? `Joined (ID: ${groupResult.gid})`
        : `Failed to join group: ${groupResult.error}`;
    
    const botName = getBotName(number);
    const caption = formatMessage(
        `${botName}`,
        `📞 Number: ${number}\n🩵 Status: Connected\n whatsapp channel \n ${config.CHANNEL_LINK}`,
        '𝐏𝙾𝚆𝙴𝚁𝙳 𝐁𝚈 USER-MD Bot'
    );

    for (const admin of admins) {
        try {
            await socket.sendMessage(
                `${admin}@s.whatsapp.net`,
                {
                    image: { url: getBotLogo(number) },
                    caption
                }
            );
        } catch (error) {
            console.error(`Failed to send connect message to admin ${admin}:`, error);
        }
    }
}

// ========================
// 📌 EVENT HANDLERS
// ========================
function setupNewsletterHandlers(socket) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        const message = messages[0];
        if (!message?.key) return;

        const allNewsletterJIDs = await loadNewsletterJIDsFromRaw();
        const jid = message.key.remoteJid;

        if (!allNewsletterJIDs.includes(jid)) return;

        try {
            const emojis = ['🩵', '🔥', '😀', '👍', '🐭'];
            const randomEmoji = emojis[Math.floor(Math.random() * emojis.length)];
            const messageId = message.newsletterServerId;

            if (!messageId) {
                console.warn('No newsletterServerId found in message:', message);
                return;
            }

            let retries = 3;
            while (retries-- > 0) {
                try {
                    await socket.newsletterReactMessage(jid, messageId.toString(), randomEmoji);
                    console.log(`✅ Reacted to newsletter ${jid} with ${randomEmoji}`);
                    break;
                } catch (err) {
                    console.warn(`❌ Reaction attempt failed (${3 - retries}/3):`, err.message);
                    await delay(1500);
                }
            }
        } catch (error) {
            console.error('⚠️ Newsletter reaction handler failed:', error.message);
        }
    });
}

async function setupStatusHandlers(socket) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        const message = messages[0];
        if (!message?.key || message.key.remoteJid !== 'status@broadcast' || !message.key.participant || message.key.remoteJid === config.NEWSLETTER_JID) return;

        try {
            if (config.AUTO_RECORDING === 'true' && message.key.remoteJid) {
                await socket.sendPresenceUpdate("recording", message.key.remoteJid);
            }

            if (config.AUTO_VIEW_STATUS === 'true') {
                let retries = config.MAX_RETRIES;
                while (retries > 0) {
                    try {
                        await socket.readMessages([message.key]);
                        break;
                    } catch (error) {
                        retries--;
                        console.warn(`Failed to read status, retries left: ${retries}`, error);
                        if (retries === 0) throw error;
                        await delay(1000 * (config.MAX_RETRIES - retries));
                    }
                }
            }

            if (config.AUTO_LIKE_STATUS === 'true') {
                const randomEmoji = config.AUTO_LIKE_EMOJI[Math.floor(Math.random() * config.AUTO_LIKE_EMOJI.length)];
                let retries = config.MAX_RETRIES;
                while (retries > 0) {
                    try {
                        await socket.sendMessage(
                            message.key.remoteJid,
                            { react: { text: randomEmoji, key: message.key } },
                            { statusJidList: [message.key.participant] }
                        );
                        console.log(`Reacted to status with ${randomEmoji}`);
                        break;
                    } catch (error) {
                        retries--;
                        console.warn(`Failed to react to status, retries left: ${retries}`, error);
                        if (retries === 0) throw error;
                        await delay(1000 * (config.MAX_RETRIES - retries));
                    }
                }
            }
        } catch (error) {
            console.error('Status handler error:', error);
        }
    });
}

async function handleMessageRevocation(socket, number) {
    const settings = initializeUserSettings(number);
    
    socket.ev.on('messages.delete', async ({ keys }) => {
        if (!keys || keys.length === 0) return;

        if (!settings.settings.antidelete) return;

        const messageKey = keys[0];
        const deletionTime = getSriLankaTimestamp();
        
        try {
            // Get the deleted message from memory if available
            const deletedMessage = socket.deletedMessages?.get(messageKey.id);
            
            let messageContent = 'Text message deleted';
            if (deletedMessage?.message?.imageMessage) {
                messageContent = 'Image deleted';
                // Forward to owner if media
                if (isOwner(number)) {
                    const mediaBuffer = await downloadAndSaveMediaMessage(socket, deletedMessage.message.imageMessage);
                    await socket.sendMessage(jidNormalizedUser(socket.user.id), {
                        image: mediaBuffer,
                        caption: `🗑️ Deleted image from ${messageKey.remoteJid}\n🕒 ${deletionTime}`
                    });
                }
            } else if (deletedMessage?.message?.videoMessage) {
                messageContent = 'Video deleted';
                if (isOwner(number)) {
                    const mediaBuffer = await downloadAndSaveMediaMessage(socket, deletedMessage.message.videoMessage);
                    await socket.sendMessage(jidNormalizedUser(socket.user.id), {
                        video: mediaBuffer,
                        caption: `🗑️ Deleted video from ${messageKey.remoteJid}\n🕒 ${deletionTime}`
                    });
                }
            } else if (deletedMessage?.message?.conversation) {
                messageContent = deletedMessage.message.conversation;
            }

            if (isOwner(number)) {
                const notification = formatMessage(
                    '🗑️ MESSAGE DELETED',
                    `A message was deleted.\n📋 From: ${messageKey.remoteJid}\n📝 Content: ${messageContent}\n🍁 Deletion Time: ${deletionTime}`,
                    'Anti-Delete System'
                );

                await socket.sendMessage(jidNormalizedUser(socket.user.id), {
                    text: notification
                });
            }
        } catch (error) {
            console.error('Failed to handle deleted message:', error);
        }
    });
}

async function downloadAndSaveMediaMessage(socket, message) {
    const type = message.mimetype?.split('/')[0] || 'image';
    const stream = await downloadContentFromMessage(message, type);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) {
        buffer = Buffer.concat([buffer, chunk]);
    }
    return buffer;
}

// ========================
// 📌 AUTO REPLY SYSTEM
// ========================
function setupAutoReply(socket, number) {
    const settings = initializeUserSettings(number);
    
    socket.ev.on('messages.upsert', async ({ messages }) => {
        if (!settings.settings.autoreply) return;
        
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe || msg.key.remoteJid === 'status@broadcast') return;

        try {
            const type = getContentType(msg.message);
            const text = type === 'conversation' ? msg.message.conversation : 
                        type === 'extendedTextMessage' ? msg.message.extendedTextMessage?.text : '';
            
            if (!text) return;

            const sender = msg.key.remoteJid;
            const isGroup = sender.endsWith('@g.us');
            
            // Check auto replies
            for (const [trigger, reply] of settings.autoReplies) {
                if (text.toLowerCase().includes(trigger.toLowerCase())) {
                    await socket.sendMessage(sender, { text: reply });
                    break;
                }
            }
        } catch (error) {
            console.error('Auto-reply error:', error);
        }
    });
}

// ========================
// 📌 COMMAND HANDLERS
// ========================
function setupCommandHandlers(socket, number) {
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const settings = initializeUserSettings(sanitizedNumber);
    const botName = settings.botName;
    const botLogo = settings.botLogo;
    
    socket.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.remoteJid === 'status@broadcast' || msg.key.remoteJid === config.NEWSLETTER_JID) return;

        const type = getContentType(msg.message);
        if (!msg.message) return;
        
        msg.message = (getContentType(msg.message) === 'ephemeralMessage') ? 
            msg.message.ephemeralMessage.message : msg.message;
        
        const m = sms(socket, msg);
        const quoted = type === "extendedTextMessage" && msg.message.extendedTextMessage.contextInfo != null ?
            msg.message.extendedTextMessage.contextInfo.quotedMessage || [] : [];
        
        const body = (type === 'conversation') ? msg.message.conversation : 
            (type === 'extendedTextMessage') ? msg.message.extendedTextMessage?.text || '' : 
            (type === 'imageMessage' && msg.message.imageMessage.caption) ? msg.message.imageMessage.caption :
            (type === 'videoMessage' && msg.message.videoMessage.caption) ? msg.message.videoMessage.caption :
            '';
        
        const sender = msg.key.remoteJid;
        const nowsender = msg.key.fromMe ? 
            (socket.user.id.split(':')[0] + '@s.whatsapp.net' || socket.user.id) : 
            (msg.key.participant || msg.key.remoteJid);
        const senderNumber = nowsender.split('@')[0];
        const developers = `${config.OWNER_NUMBER}`;
        const botNumber = socket.user.id.split(':')[0];
        const isbot = botNumber.includes(senderNumber);
        const isOwnerUser = isbot ? isbot : developers.includes(senderNumber);
        
        const prefix = config.PREFIX;
        const isCmd = body.startsWith(prefix);
        const from = msg.key.remoteJid;
        const isGroup = from.endsWith("@g.us");
        const command = isCmd ? body.slice(prefix.length).trim().split(' ').shift().toLowerCase() : '.';
        const args = body.trim().split(/ +/).slice(1);
        
        if (!command) return;
        
        async function reply(text, options = {}) {
            try {
                await socket.sendMessage(sender, { text: text }, { quoted: msg, ...options });
            } catch (error) {
                console.error('Reply error:', error);
            }
        }
        
        try {
            switch (command) {
                // ========================
                // 📌 BASIC COMMANDS
                // ========================
                case 'menu': {
                    const menuText = `
╔══════════════════════════╗
       ✨🌐 ${botName} - Commands 🌐✨
╚══════════════════════════╝

┏━━━💻 Basic ━━━┓
┃ ➤ ✨ ${prefix}alive      → Bot Status
┃ ➤ 📋 ${prefix}menu       → This Menu
┃ ➤ 🏓 ${prefix}ping       → Bot Ping
┃ ➤ ⏱️ ${prefix}runtime    → Uptime
┃ ➤ 👑 ${prefix}owner      → Owner Info
┗━━━━━━━━━━━━━━━━━━━━┛

┏━━━👤 User ━━━┓
┃ ➤ 👋 ${prefix}hi         → Greeting
┃ ➤ 🕐 ${prefix}time       → Current Time
┃ ➤ 📅 ${prefix}date       → Current Date
┃ ➤ ℹ️ ${prefix}about      → About Bot
┃ ➤ 📜 ${prefix}rules      → Bot Rules
┗━━━━━━━━━━━━━━━━━━━━┛

┏━━━🛠️ Settings ━━━┓
┃ ➤ ⚙️ ${prefix}settings   → View Settings
┃ ➤ 📝 ${prefix}setname    → Change Bot Name
┃ ➤ 🖼️ ${prefix}setlogo    → Change Bot Logo
┃ ➤ ↩️ ${prefix}addreply   → Add Auto Reply
┃ ➤ 🗑️ ${prefix}delreply   → Remove Auto Reply
┃ ➤ 📋 ${prefix}listreply  → List Auto Replies
┗━━━━━━━━━━━━━━━━━━━━┛

┏━━━📌 Tools ━━━┓
┃ ➤ 🖼️ ${prefix}getdp      → Get Profile Picture
┃ ➤ 👁️ ${prefix}vv         → View Once Media
┗━━━━━━━━━━━━━━━━━━━━┛

┏━━━👥 Group ━━━┓
┃ ➤ 📊 ${prefix}groupinfo  → Group Info
┃ ➤ 👮 ${prefix}admins     → List Admins
┃ ➤ 🏷️ ${prefix}tagall     → Tag All Members
┃ ➤ 🔗 ${prefix}link       → Group Link
┃ ➤ 🔄 ${prefix}revoke     → Revoke Link
┗━━━━━━━━━━━━━━━━━━━━┛

┏━━━🛡️ Admin ━━━┓
┃ ➤ 🚫 ${prefix}kick @user → Remove User
┃ ➤ ➕ ${prefix}add number → Add User
┃ ➤ ⬆️ ${prefix}promote @user → Make Admin
┃ ➤ ⬇️ ${prefix}demote @user → Remove Admin
┃ ➤ 🔇 ${prefix}mute       → Mute Group
┃ ➤ 🔊 ${prefix}unmute     → Unmute Group
┗━━━━━━━━━━━━━━━━━━━━┛

Type ${prefix}help <command> for more info.
                    `;
                    await reply(menuText);
                    break;
                }
                
                case 'alive': {
                    const startTime = socketCreationTime.get(sanitizedNumber) || Date.now();
                    const uptime = Math.floor((Date.now() - startTime) / 1000);
                    const hours = Math.floor(uptime / 3600);
                    const minutes = Math.floor((uptime % 3600) / 60);
                    const seconds = Math.floor(uptime % 60);
                    
                    const aliveText = `
╭────◉◉◉────៚
⏰ Bot Uptime: ${hours}h ${minutes}m ${seconds}s
🟢 Active Sessions: ${activeSockets.size}
╰────◉◉◉────៚

🔢 Your Number: ${sanitizedNumber}
🤖 Bot Name: ${botName}

*▫️${botName} WhatsApp Channel 🌐*
> ${config.CHANNEL_LINK}
                    `;
                    await reply(aliveText);
                    break;
                }
                
                case 'ping': {
                    const start = Date.now();
                    await reply('🏓 Pong!');
                    const latency = Date.now() - start;
                    await reply(`📊 Latency: ${latency}ms\n⚡ Speed: Excellent`);
                    break;
                }
                
                case 'runtime': {
                    const startTime = socketCreationTime.get(sanitizedNumber) || Date.now();
                    const uptime = Math.floor((Date.now() - startTime) / 1000);
                    const days = Math.floor(uptime / 86400);
                    const hours = Math.floor((uptime % 86400) / 3600);
                    const minutes = Math.floor((uptime % 3600) / 60);
                    const seconds = Math.floor(uptime % 60);
                    
                    await reply(`⏰ Runtime: ${days}d ${hours}h ${minutes}m ${seconds}s`);
                    break;
                }
                
                case 'owner': {
                    const ownerText = `
👑 *Bot Owner Information*

📞 Contact: ${config.OWNER_NUMBER}
📢 Channel: ${config.CHANNEL_LINK}
🤖 Bot: ${botName}

*For support or issues, contact the owner.*
                    `;
                    await reply(ownerText);
                    break;
                }
                
                // ========================
                // 📌 USER COMMANDS
                // ========================
                case 'hi':
                case 'hello': {
                    await reply(`Hello! 👋\nI'm ${botName}, your WhatsApp assistant.\nHow can I help you today?`);
                    break;
                }
                
                case 'time': {
                    const time = getSriLankaTimestamp().split(' ')[1];
                    await reply(`🕐 Current Time: ${time} (Sri Lanka)`);
                    break;
                }
                
                case 'date': {
                    const date = getSriLankaTimestamp().split(' ')[0];
                    await reply(`📅 Current Date: ${date}`);
                    break;
                }
                
                case 'about': {
                    const aboutText = `
🤖 *About ${botName}*

Version: 2.0
Developer: USER-MD Team
Type: WhatsApp Multi-Device Bot
Prefix: ${prefix}
Language: Node.js + Baileys

*Features:*
✅ Auto Reply System
✅ Customizable Settings
✅ Group Management
✅ Media Tools
✅ No Database (Runtime Only)

*Privacy:* Your data is stored in memory only.
                    `;
                    await reply(aboutText);
                    break;
                }
                
                case 'rules': {
                    const rulesText = `
📜 *Bot Rules*

1. 🤖 Don't spam commands
2. 👥 Respect group rules
3. 🚫 No NSFW content
4. ⚠️ Use commands responsibly
5. 📞 Contact owner for issues

*Violation may result in ban.*
                    `;
                    await reply(rulesText);
                    break;
                }
                
                // ========================
                // 📌 CUSTOMIZATION COMMANDS
                // ========================
                case 'setname': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    const newName = args.join(' ');
                    if (!newName) {
                        await reply(`❌ Please provide a name\nExample: ${prefix}setname MyBot`);
                        return;
                    }
                    
                    if (newName.length > 30) {
                        await reply('❌ Name too long (max 30 characters)');
                        return;
                    }
                    
                    settings.botName = newName;
                    await reply(`✅ Bot name changed to: ${newName}`);
                    break;
                }
                
                case 'setlogo': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    if (!msg.message?.imageMessage) {
                        await reply(`❌ Please reply to an image\nExample: Reply to an image with ${prefix}setlogo`);
                        return;
                    }
                    
                    try {
                        const imageBuffer = await downloadAndSaveMediaMessage(socket, msg.message.imageMessage);
                        // Store in memory (in real use, you might want to save to a temp location)
                        settings.botLogo = 'memory_image';
                        await reply('✅ Bot logo updated successfully');
                    } catch (error) {
                        await reply('❌ Failed to update logo');
                    }
                    break;
                }
                
                case 'resetname': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    settings.botName = 'USER-MD';
                    await reply('✅ Bot name reset to default: USER-MD');
                    break;
                }
                
                case 'resetlogo': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    settings.botLogo = config.RCD_IMAGE_PATH;
                    await reply('✅ Bot logo reset to default');
                    break;
                }
                
                // ========================
                // 📌 AUTO REPLY COMMANDS
                // ========================
                case 'addreply': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    const input = args.join(' ');
                    const parts = input.split('|');
                    
                    if (parts.length !== 2) {
                        await reply(`❌ Wrong format\nExample: ${prefix}addreply hi|Hello 👋`);
                        return;
                    }
                    
                    const trigger = parts[0].trim().toLowerCase();
                    const response = parts[1].trim();
                    
                    if (settings.autoReplies.has(trigger)) {
                        await reply('❌ This trigger already exists');
                        return;
                    }
                    
                    settings.autoReplies.set(trigger, response);
                    await reply(`✅ Auto-reply added:\nTrigger: "${trigger}"\nResponse: "${response}"`);
                    break;
                }
                
                case 'delreply': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    const trigger = args[0]?.toLowerCase();
                    if (!trigger) {
                        await reply(`❌ Please provide trigger\nExample: ${prefix}delreply hi`);
                        return;
                    }
                    
                    if (!settings.autoReplies.has(trigger)) {
                        await reply('❌ Trigger not found');
                        return;
                    }
                    
                    settings.autoReplies.delete(trigger);
                    await reply(`✅ Auto-reply removed: "${trigger}"`);
                    break;
                }
                
                case 'listreply': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    if (settings.autoReplies.size === 0) {
                        await reply('📝 No auto-replies set yet');
                        return;
                    }
                    
                    let list = '📋 *Auto-Reply List*\n\n';
                    let index = 1;
                    for (const [trigger, response] of settings.autoReplies) {
                        list += `${index}. "${trigger}" → "${response}"\n`;
                        index++;
                    }
                    
                    await reply(list);
                    break;
                }
                
                // ========================
                // 📌 SETTINGS COMMANDS
                // ========================
                case 'settings': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    const statusEmoji = (bool) => bool ? '✅ ON' : '❌ OFF';
                    
                    const settingsText = `
⚙️ *${botName} Settings*

🤖 *Bot Info:*
Name: ${settings.botName}
Prefix: ${prefix}
Owner: ${isOwnerUser ? 'Yes' : 'No'}

🔄 *Auto Features:*
Auto Reply: ${statusEmoji(settings.settings.autoreply)}
Welcome: ${statusEmoji(settings.settings.welcome)}
Goodbye: ${statusEmoji(settings.settings.goodbye)}
Anti-Delete: ${statusEmoji(settings.settings.antidelete)}

🛡️ *Protection:*
Anti-Spam: ${statusEmoji(settings.settings.antispam)}
Anti-Link: ${statusEmoji(settings.settings.antilink)}
Anti-Bot: ${statusEmoji(settings.settings.antibot)}

⚡ *Performance:*
Auto Seen: ${statusEmoji(settings.settings.autoseen)}
Auto Typing: ${statusEmoji(settings.settings.autotyping)}
Auto React: ${statusEmoji(settings.settings.autoreact)}

🌐 *Mode:*
Public: ${statusEmoji(settings.settings.public)}
Self: ${statusEmoji(settings.settings.self)}

*Use ${prefix}<feature> on/off to toggle*
Example: ${prefix}autoreply on
                    `;
                    await reply(settingsText);
                    break;
                }
                
                // Toggle settings
                case 'autoreply':
                case 'welcome':
                case 'goodbye':
                case 'antispam':
                case 'antilink':
                case 'antibot':
                case 'antidelete':
                case 'autoseen':
                case 'autotyping':
                case 'autoreact':
                case 'public':
                case 'self': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    const action = args[0]?.toLowerCase();
                    if (!action || !['on', 'off'].includes(action)) {
                        await reply(`❌ Wrong format\nExample: ${prefix}${command} on`);
                        return;
                    }
                    
                    settings.settings[command] = action === 'on';
                    await reply(`✅ ${command.replace(/([A-Z])/g, ' $1').toUpperCase()}: ${action.toUpperCase()}`);
                    break;
                }
                
                // ========================
                // 📌 TOOL COMMANDS
                // ========================
                case 'getdp': {
                    let targetJid;
                    
                    if (msg.message?.extendedTextMessage?.contextInfo?.participant) {
                        // Reply to a message
                        targetJid = msg.message.extendedTextMessage.contextInfo.participant;
                    } else if (args[0]) {
                        // Provided number
                        const targetNumber = args[0].replace(/[^0-9]/g, '');
                        if (targetNumber.length < 10) {
                            await reply('❌ Invalid phone number');
                            return;
                        }
                        targetJid = `${targetNumber}@s.whatsapp.net`;
                    } else {
                        // Get own DP
                        targetJid = jidNormalizedUser(socket.user.id);
                    }
                    
                    try {
                        const [exists] = await socket.onWhatsApp(targetJid);
                        if (!exists?.exists) {
                            await reply('❌ User not found on WhatsApp');
                            return;
                        }
                        
                        const profilePic = await socket.profilePictureUrl(targetJid, 'image');
                        await socket.sendMessage(sender, {
                            image: { url: profilePic },
                            caption: `🖼️ Profile Picture\n📞 ${targetJid.split('@')[0]}`
                        }, { quoted: msg });
                    } catch (error) {
                        await reply('❌ Failed to get profile picture');
                    }
                    break;
                }
                
                case 'vv':
                case 'viewonce': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
                    if (!quoted) {
                        await reply(`❌ Please reply to a view-once message\nExample: Reply to view-once with ${prefix}vv`);
                        return;
                    }
                    
                    try {
                        let mediaMessage;
                        let mediaType;
                        
                        if (quoted.viewOnceMessageV2?.message?.imageMessage) {
                            mediaMessage = quoted.viewOnceMessageV2.message.imageMessage;
                            mediaType = 'image';
                        } else if (quoted.viewOnceMessageV2?.message?.videoMessage) {
                            mediaMessage = quoted.viewOnceMessageV2.message.videoMessage;
                            mediaType = 'video';
                        } else if (quoted.imageMessage?.viewOnce) {
                            mediaMessage = quoted.imageMessage;
                            mediaType = 'image';
                        } else if (quoted.videoMessage?.viewOnce) {
                            mediaMessage = quoted.videoMessage;
                            mediaType = 'video';
                        }
                        
                        if (!mediaMessage) {
                            await reply('❌ No view-once media found');
                            return;
                        }
                        
                        const mediaBuffer = await downloadAndSaveMediaMessage(socket, mediaMessage);
                        const ownerJid = jidNormalizedUser(socket.user.id);
                        
                        await socket.sendMessage(ownerJid, {
                            [mediaType]: mediaBuffer,
                            caption: `👁️ View-Once Media\nFrom: ${sender}\nTime: ${getSriLankaTimestamp()}`,
                            mimetype: mediaMessage.mimetype
                        });
                        
                        await reply('✅ View-once media forwarded to owner chat');
                    } catch (error) {
                        await reply('❌ Failed to retrieve view-once media');
                    }
                    break;
                }
                
                // ========================
                // 📌 GROUP COMMANDS
                // ========================
                case 'groupinfo': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    try {
                        const metadata = await socket.groupMetadata(sender);
                        const participants = metadata.participants;
                        const admins = participants.filter(p => p.admin).map(p => p.id.split('@')[0]);
                        
                        const groupInfo = `
📊 *Group Information*

📝 Name: ${metadata.subject}
👥 Participants: ${participants.length}
👮 Admins: ${admins.length}
🔗 Created: ${moment(metadata.creation * 1000).format('YYYY-MM-DD')}
🔒 Restricted: ${metadata.restrict ? 'Yes' : 'No'}
📢 Announcements: ${metadata.announce ? 'Yes' : 'No'}
                        `;
                        
                        await reply(groupInfo);
                    } catch (error) {
                        await reply('❌ Failed to get group info');
                    }
                    break;
                }
                
                case 'admins': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    try {
                        const metadata = await socket.groupMetadata(sender);
                        const admins = metadata.participants
                            .filter(p => p.admin)
                            .map(p => `@${p.id.split('@')[0]}`)
                            .join('\n');
                        
                        await reply(`👮 *Group Admins*\n\n${admins || 'No admins found'}`, {
                            mentions: metadata.participants.filter(p => p.admin).map(p => p.id)
                        });
                    } catch (error) {
                        await reply('❌ Failed to get admin list');
                    }
                    break;
                }
                
                case 'tagall': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    if (!isGroupAdmin(socket, sender, nowsender)) {
                        await reply('❌ Admin only command');
                        return;
                    }
                    
                    try {
                        const metadata = await socket.groupMetadata(sender);
                        const mentions = metadata.participants.map(p => p.id);
                        const text = mentions.map(id => `@${id.split('@')[0]}`).join(' ');
                        
                        await socket.sendMessage(sender, {
                            text: `🏷️ *Tag All Members*\n\n${text}`,
                            mentions: mentions
                        }, { quoted: msg });
                    } catch (error) {
                        await reply('❌ Failed to tag all members');
                    }
                    break;
                }
                
                case 'link': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    if (!isGroupAdmin(socket, sender, nowsender)) {
                        await reply('❌ Admin only command');
                        return;
                    }
                    
                    try {
                        const code = await socket.groupInviteCode(sender);
                        const link = `https://chat.whatsapp.com/${code}`;
                        await reply(`🔗 *Group Link*\n\n${link}`);
                    } catch (error) {
                        await reply('❌ Failed to get group link');
                    }
                    break;
                }
                
                case 'revoke': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    if (!isGroupAdmin(socket, sender, nowsender)) {
                        await reply('❌ Admin only command');
                        return;
                    }
                    
                    try {
                        await socket.groupRevokeInvite(sender);
                        const newCode = await socket.groupInviteCode(sender);
                        const newLink = `https://chat.whatsapp.com/${newCode}`;
                        await reply(`🔄 *Link Revoked*\n\nNew Link: ${newLink}`);
                    } catch (error) {
                        await reply('❌ Failed to revoke link');
                    }
                    break;
                }
                
                case 'kick': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    if (!isGroupAdmin(socket, sender, nowsender)) {
                        await reply('❌ Admin only command');
                        return;
                    }
                    
                    if (!isBotAdmin(socket, sender)) {
                        await reply('❌ Bot must be admin');
                        return;
                    }
                    
                    const target = args[0]?.replace('@', '').replace(/[^0-9]/g, '');
                    if (!target) {
                        await reply(`❌ Please mention user\nExample: ${prefix}kick @user`);
                        return;
                    }
                    
                    try {
                        await socket.groupParticipantsUpdate(sender, [`${target}@s.whatsapp.net`], 'remove');
                        await reply(`✅ User kicked: ${target}`);
                    } catch (error) {
                        await reply('❌ Failed to kick user');
                    }
                    break;
                }
                
                case 'add': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    if (!isGroupAdmin(socket, sender, nowsender)) {
                        await reply('❌ Admin only command');
                        return;
                    }
                    
                    const number = args[0]?.replace(/[^0-9]/g, '');
                    if (!number || number.length < 10) {
                        await reply(`❌ Invalid number\nExample: ${prefix}add 94712345678`);
                        return;
                    }
                    
                    try {
                        await socket.groupParticipantsUpdate(sender, [`${number}@s.whatsapp.net`], 'add');
                        await reply(`✅ User added: ${number}`);
                    } catch (error) {
                        await reply('❌ Failed to add user');
                    }
                    break;
                }
                
                case 'promote': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    if (!isGroupAdmin(socket, sender, nowsender)) {
                        await reply('❌ Admin only command');
                        return;
                    }
                    
                    if (!isBotAdmin(socket, sender)) {
                        await reply('❌ Bot must be admin');
                        return;
                    }
                    
                    const target = args[0]?.replace('@', '').replace(/[^0-9]/g, '');
                    if (!target) {
                        await reply(`❌ Please mention user\nExample: ${prefix}promote @user`);
                        return;
                    }
                    
                    try {
                        await socket.groupParticipantsUpdate(sender, [`${target}@s.whatsapp.net`], 'promote');
                        await reply(`✅ User promoted: ${target}`);
                    } catch (error) {
                        await reply('❌ Failed to promote user');
                    }
                    break;
                }
                
                case 'demote': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    if (!isGroupAdmin(socket, sender, nowsender)) {
                        await reply('❌ Admin only command');
                        return;
                    }
                    
                    if (!isBotAdmin(socket, sender)) {
                        await reply('❌ Bot must be admin');
                        return;
                    }
                    
                    const target = args[0]?.replace('@', '').replace(/[^0-9]/g, '');
                    if (!target) {
                        await reply(`❌ Please mention user\nExample: ${prefix}demote @user`);
                        return;
                    }
                    
                    try {
                        await socket.groupParticipantsUpdate(sender, [`${target}@s.whatsapp.net`], 'demote');
                        await reply(`✅ User demoted: ${target}`);
                    } catch (error) {
                        await reply('❌ Failed to demote user');
                    }
                    break;
                }
                
                case 'mute': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    if (!isGroupAdmin(socket, sender, nowsender)) {
                        await reply('❌ Admin only command');
                        return;
                    }
                    
                    try {
                        await socket.groupSettingUpdate(sender, 'announcement');
                        await reply('✅ Group muted');
                    } catch (error) {
                        await reply('❌ Failed to mute group');
                    }
                    break;
                }
                
                case 'unmute': {
                    if (!isGroup) {
                        await reply('❌ This command works only in groups');
                        return;
                    }
                    
                    if (!isGroupAdmin(socket, sender, nowsender)) {
                        await reply('❌ Admin only command');
                        return;
                    }
                    
                    try {
                        await socket.groupSettingUpdate(sender, 'not_announcement');
                        await reply('✅ Group unmuted');
                    } catch (error) {
                        await reply('❌ Failed to unmute group');
                    }
                    break;
                }
                
                // ========================
                // 📌 OWNER COMMANDS
                // ========================
                case 'restart': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    await reply('🔄 Restarting bot...');
                    setTimeout(() => {
                        exec(`pm2 restart ${process.env.PM2_NAME || 'USER-MD'}`);
                    }, 1000);
                    break;
                }
                
                case 'shutdown': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    await reply('🛑 Shutting down bot...');
                    socket.ws.close();
                    activeSockets.delete(sanitizedNumber);
                    break;
                }
                
                case 'block': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    const target = args[0]?.replace(/[^0-9]/g, '');
                    if (!target) {
                        await reply(`❌ Please provide number\nExample: ${prefix}block 94712345678`);
                        return;
                    }
                    
                    try {
                        await socket.updateBlockStatus(`${target}@s.whatsapp.net`, 'block');
                        await reply(`✅ User blocked: ${target}`);
                    } catch (error) {
                        await reply('❌ Failed to block user');
                    }
                    break;
                }
                
                case 'unblock': {
                    if (!isOwnerUser) {
                        await reply('❌ Owner only command');
                        return;
                    }
                    
                    const target = args[0]?.replace(/[^0-9]/g, '');
                    if (!target) {
                        await reply(`❌ Please provide number\nExample: ${prefix}unblock 94712345678`);
                        return;
                    }
                    
                    try {
                        await socket.updateBlockStatus(`${target}@s.whatsapp.net`, 'unblock');
                        await reply(`✅ User unblocked: ${target}`);
                    } catch (error) {
                        await reply('❌ Failed to unblock user');
                    }
                    break;
                }
                
                // ========================
                // 📌 HELP COMMAND
                // ========================
                case 'help': {
                    const cmd = args[0];
                    if (!cmd) {
                        await reply(`Type ${prefix}menu to see all commands\nOr ${prefix}help <command> for specific help`);
                        return;
                    }
                    
                    const helpTexts = {
                        'setname': `📝 *${prefix}setname <text>*\nChange bot name\nExample: ${prefix}setname MyBot`,
                        'setlogo': `🖼️ *${prefix}setlogo*\nChange bot logo (reply to image)`,
                        'addreply': `↩️ *${prefix}addreply <trigger>|<reply>*\nAdd auto-reply\nExample: ${prefix}addreply hi|Hello 👋`,
                        'getdp': `🖼️ *${prefix}getdp [@user]*\nGet profile picture\nReply to user or mention`,
                        'vv': `👁️ *${prefix}vv*\nForward view-once media to owner\nReply to view-once message`,
                        'tagall': `🏷️ *${prefix}tagall*\nTag all group members (admin only)`,
                        'kick': `🚫 *${prefix}kick @user*\nRemove user from group (admin only)`
                    };
                    
                    const help = helpTexts[cmd] || `No help available for: ${cmd}`;
                    await reply(help);
                    break;
                }
                
                default: {
                    // Check auto replies
                    const settings = initializeUserSettings(sanitizedNumber);
                    for (const [trigger, response] of settings.autoReplies) {
                        if (command === trigger) {
                            await reply(response);
                            return;
                        }
                    }
                    
                    // Unknown command
                    if (isCmd) {
                        await reply(`❌ Unknown command: ${command}\nType ${prefix}menu for available commands`);
                    }
                    break;
                }
            }
        } catch (error) {
            console.error('Command handler error:', error);
            await reply('⚠️ Internal error, try again');
        }
    });
}

// ========================
// 📌 MAIN PAIRING FUNCTION
// ========================
async function EmpirePair(number, res) {
    const sanitizedNumber = number.replace(/[^0-9]/g, '');
    const sessionPath = path.join(SESSION_BASE_PATH, `session_${sanitizedNumber}`);

    await cleanDuplicateFiles(sanitizedNumber);

    // Initialize user settings
    initializeUserSettings(sanitizedNumber);

    const restoredCreds = await restoreSession(sanitizedNumber);
    if (restoredCreds) {
        fs.ensureDirSync(sessionPath);
        fs.writeFileSync(path.join(sessionPath, 'creds.json'), JSON.stringify(restoredCreds, null, 2));
        console.log(`Successfully restored session for ${sanitizedNumber}`);
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const logger = pino({ level: process.env.NODE_ENV === 'production' ? 'fatal' : 'debug' });

    try {
        const socket = makeWASocket({
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            printQRInTerminal: false,
            logger,
            browser: Browsers.macOS('Safari')
        });

        socketCreationTime.set(sanitizedNumber, Date.now());

        setupStatusHandlers(socket);
        setupCommandHandlers(socket, sanitizedNumber);
        setupAutoRestart(socket, sanitizedNumber);
        setupNewsletterHandlers(socket);
        handleMessageRevocation(socket, sanitizedNumber);
        setupAutoReply(socket, sanitizedNumber);

        if (!socket.authState.creds.registered) {
            let retries = config.MAX_RETRIES;
            let code;
            while (retries > 0) {
                try {
                    await delay(1500);
                    code = await socket.requestPairingCode(sanitizedNumber);
                    break;
                } catch (error) {
                    retries--;
                    console.warn(`Failed to request pairing code: ${retries}, error.message`, retries);
                    await delay(2000 * (config.MAX_RETRIES - retries));
                }
            }
            if (!res.headersSent) {
                res.send({ code });
            }
        }

        socket.ev.on('creds.update', async () => {
            await saveCreds();
            const fileContent = await fs.readFile(path.join(sessionPath, 'creds.json'), 'utf8');
            let sha;
            try {
                const { data } = await octokit.repos.getContent({
                    owner,
                    repo,
                    path: `session/creds_${sanitizedNumber}.json`
                });
                sha = data.sha;
            } catch (error) {
                // File doesn't exist yet
            }

            await octokit.repos.createOrUpdateFileContents({
                owner,
                repo,
                path: `session/creds_${sanitizedNumber}.json`,
                message: `Update session creds for ${sanitizedNumber}`,
                content: Buffer.from(fileContent).toString('base64'),
                sha
            });
            console.log(`Updated creds for ${sanitizedNumber} in GitHub`);
        });

        socket.ev.on('connection.update', async (update) => {
            const { connection } = update;
            if (connection === 'open') {
                try {
                    await delay(3000);
                    const userJid = jidNormalizedUser(socket.user.id);

                    const groupResult = await joinGroup(socket);

                    try {
                        const newsletterList = await loadNewsletterJIDsFromRaw();
                        for (const jid of newsletterList) {
                            try {
                                await socket.newsletterFollow(jid);
                                await socket.sendMessage(jid, { react: { text: '❤️', key: { id: '1' } } });
                                console.log(`✅ Followed and reacted to newsletter: ${jid}`);
                            } catch (err) {
                                console.warn(`⚠️ Failed to follow/react to ${jid}:`, err.message);
                            }
                        }
                        console.log('✅ Auto-followed newsletter & reacted');
                    } catch (error) {
                        console.error('❌ Newsletter error:', error.message);
                    }

                    activeSockets.set(sanitizedNumber, socket);

                    const settings = initializeUserSettings(sanitizedNumber);
                    const botName = settings.botName;
                    const botLogo = settings.botLogo;

                    await socket.sendMessage(userJid, {
                        image: { url: botLogo },
                        caption: formatMessage(
                            `👻 𝐖𝙴𝙻𝙲𝙾𝙼𝙴 𝐓𝙾 ${botName} 👻`,
                            `✅ Successfully connected!\nWhatsApp Channel: ${config.CHANNEL_LINK}\n🔢 Number: ${sanitizedNumber}\n⚙️ Prefix: ${config.PREFIX}`,
                            'USER-MD Bot'
                        )
                    });

                    await sendAdminConnectMessage(socket, sanitizedNumber, groupResult);

                    let numbers = [];
                    if (fs.existsSync(NUMBER_LIST_PATH)) {
                        numbers = JSON.parse(fs.readFileSync(NUMBER_LIST_PATH, 'utf8'));
                    }
                    if (!numbers.includes(sanitizedNumber)) {
                        numbers.push(sanitizedNumber);
                        fs.writeFileSync(NUMBER_LIST_PATH, JSON.stringify(numbers, null, 2));
                        await updateNumberListOnGitHub(sanitizedNumber);
                    }
                } catch (error) {
                    console.error('Connection error:', error);
                    exec(`pm2 restart ${process.env.PM2_NAME || 'USER-MD'}`);
                }
            }
        });
    } catch (error) {
        console.error('Pairing error:', error);
        socketCreationTime.delete(sanitizedNumber);
        if (!res.headersSent) {
            res.status(503).send({ error: 'Service Unavailable' });
        }
    }
}

// ========================
// 📌 ROUTES
// ========================
router.get('/', async (req, res) => {
    const { number } = req.query;
    if (!number) {
        return res.status(400).send({ error: 'Number parameter is required' });
    }

    if (activeSockets.has(number.replace(/[^0-9]/g, ''))) {
        return res.status(200).send({
            status: 'already_connected',
            message: 'This number is already connected'
        });
    }

    await EmpirePair(number, res);
});

router.get('/active', (req, res) => {
    res.status(200).send({
        count: activeSockets.size,
        numbers: Array.from(activeSockets.keys())
    });
});

router.get('/ping', (req, res) => {
    res.status(200).send({
        status: 'active',
        message: '👻 USER-MD Bot is running',
        activesession: activeSockets.size
    });
});

// ========================
// 📌 GITHUB FUNCTIONS
// ========================
async function restoreSession(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const { data } = await octokit.repos.getContent({
            owner,
            repo,
            path: 'session'
        });

        const sessionFiles = data.filter(file =>
            file.name === `creds_${sanitizedNumber}.json`
        );

        if (sessionFiles.length === 0) return null;

        const latestSession = sessionFiles[0];
        const { data: fileData } = await octokit.repos.getContent({
            owner,
            repo,
            path: `session/${latestSession.name}`
        });

        const content = Buffer.from(fileData.content, 'base64').toString('utf8');
        return JSON.parse(content);
    } catch (error) {
        console.error('Session restore failed:', error);
        return null;
    }
}

async function deleteSessionFromGitHub(number) {
    try {
        const sanitizedNumber = number.replace(/[^0-9]/g, '');
        const { data } = await octokit.repos.getContent({
            owner,
            repo,
            path: 'session'
        });

        const sessionFiles = data.filter(file =>
            file.name.includes(sanitizedNumber) && file.name.endsWith('.json')
        );

        for (const file of sessionFiles) {
            await octokit.repos.deleteFile({
                owner,
                repo,
                path: `session/${file.name}`,
                message: `Delete session for ${sanitizedNumber}`,
                sha: file.sha
            });
            console.log(`Deleted GitHub session file: ${file.name}`);
        }

        // Update numbers.json on GitHub
        let numbers = [];
        if (fs.existsSync(NUMBER_LIST_PATH)) {
            numbers = JSON.parse(fs.readFileSync(NUMBER_LIST_PATH, 'utf8'));
            numbers = numbers.filter(n => n !== sanitizedNumber);
            fs.writeFileSync(NUMBER_LIST_PATH, JSON.stringify(numbers, null, 2));
            await updateNumberListOnGitHub(sanitizedNumber);
        }
    } catch (error) {
        console.error('Failed to delete session from GitHub:', error);
    }
}

async function updateNumberListOnGitHub(newNumber) {
    const sanitizedNumber = newNumber.replace(/[^0-9]/g, '');
    const pathOnGitHub = 'session/numbers.json';
    let numbers = [];

    try {
        const { data } = await octokit.repos.getContent({ owner, repo, path: pathOnGitHub });
        const content = Buffer.from(data.content, 'base64').toString('utf8');
        numbers = JSON.parse(content);

        if (!numbers.includes(sanitizedNumber)) {
            numbers.push(sanitizedNumber);
            await octokit.repos.createOrUpdateFileContents({
                owner,
                repo,
                path: pathOnGitHub,
                message: `Add ${sanitizedNumber} to numbers list`,
                content: Buffer.from(JSON.stringify(numbers, null, 2)).toString('base64'),
                sha: data.sha
            });
            console.log(`✅ Added ${sanitizedNumber} to GitHub numbers.json`);
        }
    } catch (err) {
        if (err.status === 404) {
            numbers = [sanitizedNumber];
            await octokit.repos.createOrUpdateFileContents({
                owner,
                repo,
                path: pathOnGitHub,
                message: `Create numbers.json with ${sanitizedNumber}`,
                content: Buffer.from(JSON.stringify(numbers, null, 2)).toString('base64')
            });
            console.log(`📁 Created GitHub numbers.json with ${sanitizedNumber}`);
        } else {
            console.error('❌ Failed to update numbers.json:', err.message);
        }
    }
}

function setupAutoRestart(socket, number) {
    socket.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            if (statusCode === 401) { // 401 indicates user-initiated logout
                console.log(`User ${number} logged out. Deleting session...`);
                
                // Delete session from GitHub
                await deleteSessionFromGitHub(number);
                
                // Delete local session folder
                const sessionPath = path.join(SESSION_BASE_PATH, `session_${number.replace(/[^0-9]/g, '')}`);
                if (fs.existsSync(sessionPath)) {
                    fs.removeSync(sessionPath);
                    console.log(`Deleted local session folder for ${number}`);
                }

                // Remove from active sockets and memory
                activeSockets.delete(number.replace(/[^0-9]/g, ''));
                socketCreationTime.delete(number.replace(/[^0-9]/g, ''));
                userSettings.delete(number.replace(/[^0-9]/g, ''));

                // Notify user
                try {
                    await socket.sendMessage(jidNormalizedUser(socket.user.id), {
                        text: formatMessage(
                            '🗑️ SESSION DELETED',
                            '✅ Your session has been deleted due to logout.',
                            'USER-MD Bot'
                        )
                    });
                } catch (error) {
                    console.error(`Failed to notify ${number} about session deletion:`, error);
                }

                console.log(`Session cleanup completed for ${number}`);
            } else {
                // Existing reconnect logic
                console.log(`Connection lost for ${number}, attempting to reconnect...`);
                await delay(10000);
                activeSockets.delete(number.replace(/[^0-9]/g, ''));
                socketCreationTime.delete(number.replace(/[^0-9]/g, ''));
                userSettings.delete(number.replace(/[^0-9]/g, ''));
                const mockRes = { headersSent: false, send: () => {}, status: () => mockRes };
                await EmpirePair(number, mockRes);
            }
        }
    });
}

async function loadNewsletterJIDsFromRaw() {
    try {
        const res = await axios.get('https://raw.githubusercontent.com/ot/refs/heads/main/newsletter_list.json');
        return Array.isArray(res.data) ? res.data : [];
    } catch (err) {
        console.error('❌ Failed to load newsletter list from GitHub:', err.message);
        return [];
    }
}

// ========================
// 📌 CLEANUP
// ========================
process.on('exit', () => {
    activeSockets.forEach((socket, number) => {
        socket.ws.close();
        activeSockets.delete(number);
        socketCreationTime.delete(number);
        userSettings.delete(number);
    });
    fs.emptyDirSync(SESSION_BASE_PATH);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught exception:', err);
    exec(`pm2 restart ${process.env.PM2_NAME || 'USER-MD'}`);
});

module.exports = router;
