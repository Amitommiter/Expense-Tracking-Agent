let NEXT_PUBLIC_SUPABASE_URL = "https://piaseqzyqghocejgevyd.supabase.co";
let NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_3vu_AvOERcs3d2yafkMi-w_aEed-KIZ";
let supabaseClient = window.supabase.createClient(
  NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
);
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

  const { data: signInData, error: signInError } =
    await supabaseClient.auth.signInWithPassword({
      email,
      password,
    });

  if (!signInError && signInData.session) {
    if (authStatus) {
      authStatus.textContent = "Signed in!";
    }
    window.location.replace("./index.html");
    return;
  }

  if (
    signInError &&
    signInError.message.toLowerCase().includes("email not confirmed")
  ) {
    if (authStatus) {
      authStatus.textContent =
        "Please verify your email using the confirmation link sent to your inbox.";
    }
    return;
  }

  const { data, error } = await supabaseClient.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: window.location.origin + window.location.pathname,
    },
  });

  if (error) {
    if (authStatus) {
      authStatus.textContent = `Sign-up failed: ${error.message}`;
    }
    return;
  }

  if (data.session) {
    if (authStatus) {
      authStatus.textContent = "Signed up and logged in!";
    }
    window.location.replace("./index.html");
  } else if (
    data.user &&
    Array.isArray(data.user.identities) &&
    data.user.identities.length === 0
  ) {
    if (authStatus) {
      authStatus.textContent =
        "Account already exists, but the password is incorrect (or use Continue With Google).";
    }
  } else if (authStatus) {
    authStatus.textContent =
      "Account created! Check your email link to verify your account.";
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

function redirectIfAuthenticated(session) {
  if (session && isAuthPage) {
    window.location.replace("./index.html");
  }
}

supabaseClient.auth.getSession().then(({ data }) => {
  updateAuthUI(data.session);
  redirectIfAuthenticated(data.session);
});

window.addEventListener("pageshow", () => {
  if (!isAuthPage) {
    return;
  }
  supabaseClient.auth.getSession().then(({ data }) => {
    redirectIfAuthenticated(data.session);
  });
});

supabaseClient.auth.onAuthStateChange((event, session) => {
  updateAuthUI(session);
  if (event === "SIGNED_IN" && session && isAuthPage) {
    window.location.replace("./index.html");
  }
});
