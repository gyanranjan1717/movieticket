import nodemailer from "nodemailer";
import axios from "axios";
import dotenv from "dotenv";
dotenv.config();

let cachedTransporter = null;
let cachedTransporterKey = null;

const getTransporter = () => {
  const smtpUser = process.env.SMTP_USER?.trim();
  const smtpPass = process.env.SMTP_PASS;

  if (!smtpUser || !smtpPass) {
    throw new Error(
      "Email service is not configured. Set BREVO_API_KEY (recommended on Render), RESEND_API_KEY, or SMTP_USER and SMTP_PASS."
    );
  }

  const isGmail =
    process.env.SMTP_HOST?.includes("gmail") ||
    (!process.env.SMTP_HOST && smtpUser.includes("@gmail.com"));

  const host = isGmail
    ? "smtp.gmail.com"
    : process.env.SMTP_HOST || "smtp-relay.brevo.com";
  const port = parseInt(
    process.env.SMTP_PORT || (isGmail ? "465" : "587"),
    10
  );
  const secure = port === 465;
  const normalizedPass = isGmail ? smtpPass.replace(/\s+/g, "") : smtpPass;
  const key = `${host}:${port}:${smtpUser}`;

  if (cachedTransporter && cachedTransporterKey === key) {
    return cachedTransporter;
  }

  cachedTransporter = nodemailer.createTransport({
    pool: true,
    maxConnections: 5,
    maxMessages: 100,
    host,
    port,
    secure,
    auth: {
      user: smtpUser,
      pass: normalizedPass,
    },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
  });
  cachedTransporterKey = key;

  return cachedTransporter;
};

const stripHtmlToText = (htmlContent, fallback) => {
  if (!htmlContent) return fallback;
  return htmlContent
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
};

// Sends via Brevo HTTPS API (port 443) — works on Render Free Tier where SMTP ports are blocked
const sendViaBrevoApi = async ({ senderEmail, recipient, subject, html, text }) => {
  const apiKey = process.env.BREVO_API_KEY.trim();
  const { data } = await axios.post(
    "https://api.brevo.com/v3/smtp/email",
    {
      sender: { name: "ShowTime", email: senderEmail },
      replyTo: { email: senderEmail, name: "ShowTime" },
      to: [{ email: recipient }],
      subject,
      htmlContent: html || `<p>${text}</p>`,
      textContent: text,
    },
    {
      headers: {
        "api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      timeout: 10000,
    }
  );
  return data;
};

// Sends via Resend HTTPS API (port 443) — works on Render Free Tier where SMTP ports are blocked
const sendViaResendApi = async ({ senderEmail, recipient, subject, html, text }) => {
  const apiKey = process.env.RESEND_API_KEY.trim();
  const from = process.env.RESEND_FROM_EMAIL?.trim() || `ShowTime <${senderEmail}>`;
  const { data } = await axios.post(
    "https://api.resend.com/emails",
    {
      from,
      reply_to: senderEmail,
      to: [recipient],
      subject,
      html: html || `<p>${text}</p>`,
      text,
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      timeout: 10000,
    }
  );
  return data;
};

const sendEmail = async (to, subject, body) => {
  let recipient = to;
  let emailSubject = subject;
  let htmlContent = body;

  // Support object parameter style { to, subject, html/body }
  if (typeof to === "object" && to !== null) {
    recipient = to.to || to.email;
    emailSubject = to.subject || subject;
    htmlContent = to.html || to.body || body;
  }

  if (!recipient || typeof recipient !== "string" || recipient.trim() === "") {
    throw new Error("Recipient email address is missing or invalid.");
  }

  const cleanRecipient = recipient.trim();
  const senderEmail = (
    process.env.SENDER_EMAIL ||
    process.env.SMTP_USER ||
    "noreply@showtime.com"
  ).trim();
  const finalSubject = emailSubject || "Notification from ShowTime";
  const plainText = stripHtmlToText(htmlContent, finalSubject);

  // 1. Prefer HTTPS Email APIs (required on Render Free Tier where outbound SMTP ports 25/465/587 are blocked)
  if (process.env.BREVO_API_KEY?.trim()) {
    console.log(`[Email/Brevo API] Sending email to: ${cleanRecipient} | Subject: "${finalSubject}"`);
    try {
      return await sendViaBrevoApi({
        senderEmail,
        recipient: cleanRecipient,
        subject: finalSubject,
        html: htmlContent,
        text: plainText,
      });
    } catch (err) {
      const apiMsg = err.response?.data?.message || err.message;
      throw new Error(`Brevo API error: ${apiMsg}`);
    }
  }

  if (process.env.RESEND_API_KEY?.trim()) {
    console.log(`[Email/Resend API] Sending email to: ${cleanRecipient} | Subject: "${finalSubject}"`);
    try {
      return await sendViaResendApi({
        senderEmail,
        recipient: cleanRecipient,
        subject: finalSubject,
        html: htmlContent,
        text: plainText,
      });
    } catch (err) {
      const apiMsg = err.response?.data?.message || err.message;
      throw new Error(`Resend API error: ${apiMsg}`);
    }
  }

  // 2. Fallback to Nodemailer SMTP (local dev or hosts with open outbound SMTP)
  const transporter = getTransporter();
  console.log(`[NodeMailer] Sending email to: ${cleanRecipient} | Subject: "${finalSubject}"`);

  const response = await transporter.sendMail({
    from: `"ShowTime" <${senderEmail}>`,
    replyTo: senderEmail,
    to: cleanRecipient,
    subject: finalSubject,
    text: plainText,
    html: htmlContent || "",
    headers: {
      "X-Priority": "1",
      "X-MSMail-Priority": "High",
      Importance: "High",
    },
  });

  return response;
};

export default sendEmail;

