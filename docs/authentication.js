let NEXT_PUBLIC_SUPABASE_URL = "https://piaseqzyqghocejgevyd.supabase.co";
let NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_3vu_AvOERcs3d2yafkMi-w_aEed-KIZ";
let supabaseClient = window.supabase.createClient(
  NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
);
const signupForm = document.getElementById("Signup");
const AUTH_API_BASE =
  window.location.hostname === "localhost" ||
  window.location.hostname === "127.0.0.1"
    ? ""
    : "https://expense-tracking-agent.onrender.com";
const authStatus = document.getElementById("auth-status");
const googlelogin = document.getElementById("google-login");
const logoutBtn = document.getElementById("logout");

const normalEmailPanel = document.getElementById("NormalEmail");
const userPanel = document.getElementById("user-panel");
const userEmailText = document.getElementById("user-email");

let oauthPollTimer = null;

async function signInWithGoogle() {
  if (authStatus) {
    authStatus.textContent = "Opening Google sign-in...";
  }

  const width = 500;
  const height = 650;
  const left = Math.max(
    0,
    Math.round(window.screenX + (window.outerWidth - width) / 2)
  );
  const top = Math.max(
    0,
    Math.round(window.screenY + (window.outerHeight - height) / 2)
  );
  const popup = window.open(
    "",
    "google-oauth",
    `width=${width},height=${height},left=${left},top=${top}`
  );

  const { data, error } = await supabaseClient.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: window.location.origin + window.location.pathname,
      skipBrowserRedirect: true,
      queryParams: {
        access_type: "offline",
        prompt: "consent",
      },
    },
  });

  if (error || !data?.url) {
    popup?.close();
    if (authStatus) {
      authStatus.textContent = `Google sign-in failed: ${
        error?.message || "Could not start Google sign-in."
      }`;
    }
    return;
  }

  if (!popup || popup.closed) {
    window.location.assign(data.url);
    return;
  }

  popup.location.href = data.url;
  if (oauthPollTimer) {
    clearInterval(oauthPollTimer);
  }
  oauthPollTimer = setInterval(async () => {
    if (!popup.closed) {
      return;
    }
    clearInterval(oauthPollTimer);
    oauthPollTimer = null;
    const { data: sessionData } = await supabaseClient.auth.getSession();
    if (sessionData.session) {
      completeAuthRedirect(sessionData.session);
    } else if (authStatus) {
      authStatus.textContent = "Google sign-in was cancelled.";
    }
  }, 400);
}
googlelogin?.addEventListener("click", signInWithGoogle);


async function handleSignup(event) {
  event.preventDefault();
  const submitBtn = signupForm?.querySelector('button[type="submit"]');
  if (submitBtn?.disabled) {
    return;
  }

  const email = document.getElementById("signup-email").value.trim();
  const password = document.getElementById("signup-password").value;
  const btnLabel = submitBtn?.querySelector(".btn-label");
  const defaultLabel = btnLabel?.textContent || "Continue with email";
  let redirecting = false;

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.classList.add("is-loading");
    submitBtn.setAttribute("aria-busy", "true");
    if (btnLabel) {
      btnLabel.textContent = "Please wait...";
    }
  }
  if (authStatus) {
    authStatus.textContent = "";
  }

  try {
    const res = await fetch(`${AUTH_API_BASE}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        emailRedirectTo: window.location.origin + window.location.pathname,
      }),
    });

    const rawText = await res.text();
    let data = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch (_) {}

    if (!res.ok) {
      if (authStatus) {
        authStatus.textContent =
          data.error || `Request failed (${res.status}).`;
      }
      return;
    }

    if (data.session) {
      const { error: sessionError } = await supabaseClient.auth.setSession({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
      });
      if (sessionError) {
        if (authStatus) {
          authStatus.textContent = `Failed to save session: ${sessionError.message}`;
        }
        return;
      }
      if (authStatus) {
        authStatus.textContent = data.message || "Signed in!";
      }
      redirecting = true;
      window.location.replace("./index.html");
      return;
    }

    if (authStatus) {
      authStatus.textContent =
        data.message ||
        "Account created! Check your email link to verify your account.";
    }
  } catch (err) {
    if (authStatus) {
      authStatus.textContent = "Could not reach the server.";
    }
  } finally {
    if (submitBtn && !redirecting) {
      submitBtn.disabled = false;
      submitBtn.classList.remove("is-loading");
      submitBtn.removeAttribute("aria-busy");
      if (btnLabel) {
        btnLabel.textContent = defaultLabel;
      }
    }
  }
}
signupForm?.addEventListener("submit", handleSignup);



async function handleLogout() {
  const { error } = await supabaseClient.auth.signOut();
  if (error) {
    if (authStatus) {
      authStatus.textContent = `Logout failed: ${error.message}`;
    } else {
      alert(`Logout failed: ${error.message}`);
    }
    return;
  }
  if (authStatus) {
    authStatus.textContent = "Signed out.";
  }
  if (!isAuthPage) {
    window.location.replace("./authentication.html");
  }
}
logoutBtn?.addEventListener("click", handleLogout);



function updateAuthUI(session) {
  if (session?.user) {
    normalEmailPanel?.classList.add("hidden");
    userPanel?.classList.remove("hidden");
    if (userEmailText) {
      userEmailText.textContent = session.user.email ?? "";
    }
  } else {
    userPanel?.classList.add("hidden");
    normalEmailPanel?.classList.remove("hidden");
    if (userEmailText) {
      userEmailText.textContent = "";
    }
  }
}

async function getAccessToken() {
  const { data, error } = await supabaseClient.auth.getSession();
  if (error) {
    console.error("Failed to get session:", error.message);
    return null;
  }
  return data.session?.access_token ?? null;
}

const isAuthPage = Boolean(signupForm);
const isOAuthPopup = Boolean(
  (window.opener && window.opener !== window) || window.name === "google-oauth"
);

function completeAuthRedirect(session) {
  if (!session) {
    return;
  }
  if (isOAuthPopup) {
    try {
      window.opener?.postMessage(
        { type: "SUPABASE_AUTH_SUCCESS" },
        window.location.origin
      );
    } catch (_) {}
    window.close();
    return;
  }
  if (!isAuthPage) {
    return;
  }
  if (oauthPollTimer) {
    clearInterval(oauthPollTimer);
    oauthPollTimer = null;
  }
  window.location.replace("./index.html");
}

window.addEventListener("message", async (event) => {
  if (
    event.origin !== window.location.origin ||
    event.data?.type !== "SUPABASE_AUTH_SUCCESS"
  ) {
    return;
  }
  const { data } = await supabaseClient.auth.getSession();
  completeAuthRedirect(data.session);
});

supabaseClient.auth.getSession().then(({ data }) => {
  updateAuthUI(data.session);
  completeAuthRedirect(data.session);
});

window.addEventListener("pageshow", () => {
  if (!isAuthPage) {
    return;
  }
  supabaseClient.auth.getSession().then(({ data }) => {
    completeAuthRedirect(data.session);
  });
});

supabaseClient.auth.onAuthStateChange((event, session) => {
  updateAuthUI(session);
  if (event === "SIGNED_IN" && session) {
    completeAuthRedirect(session);
  }
});
