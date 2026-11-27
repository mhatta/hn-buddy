import type { APIRoute } from 'astro';

// Interface for the Turnstile verification response
interface TurnstileVerificationResponse {
  success: boolean;
  'error-codes'?: string[];
  challenge_ts?: string; 
  hostname?: string;
  action?: string;
  cdata?: string;
}

export const POST: APIRoute = async ({ request, locals }) => {
  const { env: cloudflareEnv } = locals.runtime;
  const LISTMONK_API_URL = cloudflareEnv.ASTRO_LISTMONK_API_URL;
  const LISTMONK_API_CREDENTIALS = cloudflareEnv.ASTRO_LISTMONK_API_KEY;
  const turnstileSecretKeyFromEnv = cloudflareEnv.ASTRO_TURNSTILE_SECRET_KEY;

  if (!LISTMONK_API_URL || !LISTMONK_API_CREDENTIALS) {
    console.error("Listmonk API URL or Credentials not set for subscription.");
    return new Response(
      JSON.stringify({
        message: "Subscription service is not configured correctly.",
        success: false,
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }

  // Validate Turnstile Secret Key
  let validatedTurnstileSecretKey: string;
  if (typeof turnstileSecretKeyFromEnv === 'string' && turnstileSecretKeyFromEnv.trim() !== '') {
    validatedTurnstileSecretKey = turnstileSecretKeyFromEnv;
  } else {
    console.error("Turnstile secret key (ASTRO_TURNSTILE_SECRET_KEY) is not configured or is not a valid non-empty string.");
    return new Response(
      JSON.stringify({ message: 'Security check configuration error.', success: false }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }

  let formData;
  let turnstileTokenValue: string;

  try {
    formData = await request.formData();
    const rawTurnstileToken = formData.get('cf-turnstile-response');

    if (typeof rawTurnstileToken !== 'string' || rawTurnstileToken.trim() === '') {
      return new Response(
        JSON.stringify({ message: 'Invalid or missing security token. Please try again.', success: false }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    turnstileTokenValue = rawTurnstileToken;

    const verificationURL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
    const verificationBody = new URLSearchParams();
    verificationBody.append('secret', validatedTurnstileSecretKey);
    verificationBody.append('response', turnstileTokenValue);
    const clientIP = request.headers.get('CF-Connecting-IP');
    if (clientIP) {
      verificationBody.append('remoteip', clientIP);
    }

    const verificationResponse = await fetch(verificationURL, {
      method: 'POST',
      body: verificationBody,
    });

    const verificationResult = await verificationResponse.json() as TurnstileVerificationResponse;

    if (!verificationResult.success) {
      console.warn('Turnstile verification failed:', verificationResult['error-codes']);
      return new Response(
        JSON.stringify({ 
          message: 'Security check failed. Please try again.',
          success: false, 
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    }
  } catch (e) {
    console.error("Error during Turnstile verification or form data parsing:", e);
    return new Response(
      JSON.stringify({ message: 'Error processing security check.', success: false }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
  
  try {
    const emailValue = formData.get('email');
    const nameValue = formData.get('name');
    
    const email = typeof emailValue === 'string' ? emailValue : '';
    const name = typeof nameValue === 'string' ? nameValue : '';

    if (!email || !validateEmail(email)) {
      return new Response(
        JSON.stringify({ message: 'Invalid email address provided.', success: false }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // New sign-ups go to a double opt-in list: Listmonk e-mails a
    // confirmation link, and unconfirmed addresses receive no campaigns.
    // This stops people from subscribing someone else's address.
    const listId = Number(cloudflareEnv.ASTRO_LISTMONK_SUBSCRIBE_LIST_ID || '1');
    const subscriberData = {
      email: email,
      name: name,
      status: 'enabled',
      lists: [listId],
      preconfirm_subscriptions: false,
    };

    const encodedCredentials = btoa(LISTMONK_API_CREDENTIALS);
    const subscribeUrl = `${LISTMONK_API_URL}/api/subscribers`;

    const response = await fetch(subscribeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Basic ${encodedCredentials}`,
      },
      body: JSON.stringify(subscriberData),
    });

    // 409 = address already exists. Answer exactly as for a new sign-up so
    // the form cannot be used to find out who is subscribed.
    if (!response.ok && response.status !== 409) {
      const detail = await response.text().catch(() => '');
      console.error(`Listmonk subscription failed (Status ${response.status}):`, detail);
      return new Response(
        JSON.stringify({ message: '登録処理に失敗しました。時間をおいて再度お試しください。', success: false }),
        { status: 502, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        message: "確認メールを送信しました。メール内のリンクをクリックすると登録が完了し、毎朝8時（日本時間）にHN 日々のまとめをお届けします。",
        success: true,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('Error processing subscription after Turnstile check:', error);
    return new Response(
      JSON.stringify({ message: '登録処理に失敗しました。時間をおいて再度お試しください。', success: false }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
};

function validateEmail(email: string): boolean {
  const re = /^(([^<>()[\]\\.,;:\s@"]+(\.[^<>()[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/;
  return re.test(String(email).toLowerCase());
} 