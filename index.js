require('dotenv').config();
const axios = require('axios');
const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');

// Configuration
const CONFIG = {
    clientId: process.env.ZOHO_CLIENT_ID,
    clientSecret: process.env.ZOHO_CLIENT_SECRET,
    refreshToken: process.env.ZOHO_REFRESH_TOKEN,
    folderId: process.env.ZOHO_FOLDER_ID,
    domain: process.env.ZOHO_DOMAIN || 'zoho.com', // zoho.com, zoho.in, etc.
    smtpUser: process.env.SMTP_USER,
    smtpPass: process.env.SMTP_PASS,
    recruitEmail: process.env.RECRUIT_EMAIL,
    pollInterval: 2 * 60 * 60 * 1000 // 2 hours
};

const DB_FILE = path.join(__dirname, 'processed_files.json');

// State Management
let processedFiles = [];
if (fs.existsSync(DB_FILE)) {
    try {
        processedFiles = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    } catch (e) {
        processedFiles = [];
    }
}

function saveState() {
    fs.writeFileSync(DB_FILE, JSON.stringify(processedFiles, null, 2));
}

// Nodemailer Transporter
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: CONFIG.smtpUser,
        pass: CONFIG.smtpPass
    }
});

// Helper: Get Access Token
async function getAccessToken() {
    try {
        const tokenUrl = `https://accounts.${CONFIG.domain}/oauth/v2/token`;
        const response = await axios.post(tokenUrl, null, {
            params: {
                refresh_token: CONFIG.refreshToken,
                client_id: CONFIG.clientId,
                client_secret: CONFIG.clientSecret,
                grant_type: 'refresh_token'
            }
        });
        
        if (response.data.error) {
            throw new Error(`Token Error: ${response.data.error}`);
        }
        
        return response.data.access_token;
    } catch (error) {
        console.error("Error getting access token:", error.response ? error.response.data : error.message);
        return null;
    }
}

// Helper: Download File
async function downloadFile(fileId, accessToken) {
    try {
        const downloadUrl = `https://workdrive.${CONFIG.domain}/api/v1/download/${fileId}`;
        const response = await axios.get(downloadUrl, {
            headers: { 'Authorization': `Zoho-oauthtoken ${accessToken}` },
            responseType: 'arraybuffer'
        });
        return response.data;
    } catch (error) {
        console.error(`Error downloading file ${fileId}:`, error.message);
        return null;
    }
}

// Helper: Delete File (Move to Trash)
async function deleteFile(fileId, accessToken) {
    try {
        const deleteUrl = `https://workdrive.${CONFIG.domain}/api/v1/files/${fileId}`;
        const body = {
            data: {
                attributes: {
                    status: '51' // 51 = Trash
                },
                type: 'files'
            }
        };
        
        await axios.patch(deleteUrl, JSON.stringify(body), {
            headers: { 
                'Authorization': `Zoho-oauthtoken ${accessToken}`,
                'Content-Type': 'application/vnd.api+json',
                'Accept': 'application/vnd.api+json'
            }
        });
        console.log(`File moved to trash: ${fileId}`);
        return true;
    } catch (error) {
        // Log error but generally return false so main loop proceeds
        console.error(`Warning: Failed to delete file ${fileId} (Email was sent successfully).`);
        console.error(`Deletion Error: ${error.response ? error.response.status : error.message}`);
        return false;
    }
}

// Main Polling Function
async function checkFolder() {
    const now = new Date();
    const currentHour = now.getHours();

    // Time Window Check: 9 AM to 7 PM (19:00)
    // 9:00 is >= 9, 18:59 is < 19. 19:00 should stop.
    if (currentHour < 9 || currentHour >= 19) {
        console.log(`Off-hours (${now.toLocaleTimeString()}). Execution paused until 9 AM.`);
        return;
    }

    console.log(`Checking folder for new files... ${now.toISOString()}`);
    
    // 1. Get Access Token
    const accessToken = await getAccessToken();
    if (!accessToken) return;

    // 2. List Files
    // Docs: https://workdrive.zoho.com/apidocs/v1/files/listfiles
    try {
        const listUrl = `https://workdrive.${CONFIG.domain}/api/v1/files/${CONFIG.folderId}/files`;
        const response = await axios.get(listUrl, {
            headers: { 'Authorization': `Zoho-oauthtoken ${accessToken}` },
            params: {
                'sort': 'created_time',
                'page[limit]': 20 // Check last 20 files
            }
        });

        const files = response.data.data;
        if (!files || files.length === 0) {
            console.log("No files found in folder.");
            return;
        }

        // 3. Process New Files
        for (const file of files) {
            if (file.attributes.type === 'folder') continue; // Skip sub-folders

            const fileId = file.id;
            const fileName = file.attributes.name;

            if (!processedFiles.includes(fileId)) {
                console.log(`New file found: ${fileName} (${fileId})`);

                // Download File Content
                const fileBuffer = await downloadFile(fileId, accessToken);
                
                if (fileBuffer) {
                    // Send Email
                    const mailOptions = {
                        from: CONFIG.smtpUser,
                        to: CONFIG.recruitEmail,
                        subject: `New Resume: ${fileName}`,
                        text: `Found new file in Zoho WorkDrive folder.\n\nFile: ${fileName}\n\nThis file has been processed and will be deleted from WorkDrive.`,
                        attachments: [
                            {
                                filename: fileName,
                                content: fileBuffer
                            }
                        ]
                    };

                    try {
                        await transporter.sendMail(mailOptions);
                        console.log(`Email sent for ${fileName}`);
                        
                        // Mark as processed immediately to avoid loop if delete fails
                        processedFiles.push(fileId);
                        saveState();

                        // Delete File
                        await deleteFile(fileId, accessToken);

                    } catch (emailErr) {
                        console.error(`Failed to email ${fileName}:`, emailErr.message);
                    }
                }
            }
        }

    } catch (error) {
        console.error("Error listing files:", error.response ? error.response.data : error.message);
    }
}

const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
    res.send('Zoho WorkDrive Monitor is active!');
});

app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
    startKeepAlive(); // Start self-ping
});

// Keep-Alive Mechanism (Prevents Sleep)
function startKeepAlive() {
    const interval = 14 * 60 * 1000; // 14 minutes (Render sleeps after 15)
    
    setInterval(async () => {
        // RENDER_EXTERNAL_URL is automatically set by Render
        const url = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
        
        console.log(`Sending keep-alive ping to ${url}... ${new Date().toISOString()}`);
        try {
            await axios.get(url);
            console.log("Keep-alive ping successful.");
        } catch (error) {
            console.error("Keep-alive ping failed:", error.message);
        }
    }, interval);
}

// Start Loop
console.log("Starting Zoho WorkDrive Monitor...");
checkFolder(); // Initial run
setInterval(checkFolder, CONFIG.pollInterval);
