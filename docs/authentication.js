let NEXT_PUBLIC_SUPABASE_URL = "https://piaseqzyqghocejgevyd.supabase.co";
let NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_3vu_AvOERcs3d2yafkMi-w_aEed-KIZ";
let supabaseClient = window.supabase.createClient(
  NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
);
const BACKEND_URL ="https://expense-tracking-agent.onrender.com";
const signupForm = document.getElementById("Signup");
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
    authStatus.textContent = "Signed up and logged in!";
  } else {
    authStatus.textContent = "Sign-up successful! Check your email to confirm.";
  }
}
signupForm?.addEventListener("submit", handleSignup);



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

const token = await getAccessToken();
if (token) {
    const response = await fetch(`${BACKEND_URL}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
  }
