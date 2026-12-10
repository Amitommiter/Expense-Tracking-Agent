let NEXT_PUBLIC_SUPABASE_URL = "https://piaseqzyqghocejgevyd.supabase.co";
let NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_3vu_AvOERcs3d2yafkMi-w_aEed-KIZ";
let supabaseClient = window.supabase.createClient(
  NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
);
const signupForm = document.getElementById("Signup");
const signinForm = document.getElementById("Signin");
const authStatus = document.getElementById("auth-status");
const googlelogin = document.getElementById("google-login");
const logoutBtn = document.getElementById("logout");

const normalEmailPanel = document.getElementById("NormalEmail");
const userPanel = document.getElementById("user-panel");
const userEmailText = document.getElementById("user-email");

async function signInWithGoogle() {
  authStatus.textContent = "Redirecting to Google...";
  const { data, error } = await supabaseClient.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: window.location.origin + window.location.pathname,
      queryParams: {
        access_type: "offline",
        prompt: "consent",
      },
    },
  });

  if (error) {
    authStatus.textContent = `Google sign-in failed: ${error.message}`;
  }
}
googlelogin?.addEventListener("click", signInWithGoogle);


async function handleSignup(event) {
  event.preventDefault();
  const email = document.getElementById("signup-email").value.trim();
  const password = document.getElementById("signup-password").value;
  const { data, error } = await supabaseClient.auth.signUp({
    email,
    password,
  });
  if (error) {
    authStatus.textContent = `Sign-up failed: ${error.message}`;
    return;
  }
  if (data.session) {
    if (authStatus) {
      authStatus.textContent = "Signed up and logged in!";
    }
    window.location.href = "./index.html";
  } else if (authStatus) {
    authStatus.textContent = "Sign-up successful! Check your email to confirm.";
  }
}
signupForm?.addEventListener("submit", handleSignup);

async function handleSignin(event) {
  event.preventDefault();
  const email = document.getElementById("signin-email").value.trim();
  const password = document.getElementById("signin-password").value;
  const { data, error } = await supabaseClient.auth.signInWithPassword({
    email,
    password,
  });
  if (error) {
    if (authStatus) {
      authStatus.textContent = `Sign-in failed: ${error.message}`;
    }
    return;
  }
  if (data.session) {
    if (authStatus) {
      authStatus.textContent = "Signed in!";
    }
    window.location.href = "./index.html";
  }
}
signinForm?.addEventListener("submit", handleSignin);



async function handleLogout() {
  const { error } = await supabaseClient.auth.signOut();
  if (error) {
    authStatus.textContent = `Logout failed: ${error.message}`;
    return;
  }
  authStatus.textContent = "Signed out.";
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

const isAuthPage = Boolean(signupForm || signinForm);
const hasOAuthParams =
  window.location.hash.includes("access_token") ||
  new URLSearchParams(window.location.search).has("code");

supabaseClient.auth.getSession().then(({ data }) => {
  updateAuthUI(data.session);
});

supabaseClient.auth.onAuthStateChange((event, session) => {
  updateAuthUI(session);
  if (event === "SIGNED_IN" && session && isAuthPage && hasOAuthParams) {
    window.location.href = "./index.html";
  }
});
