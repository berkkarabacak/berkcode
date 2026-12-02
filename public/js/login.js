// Return to the app page or resume a pending OAuth authorization after signing in.
const form = document.querySelector('#login-form');
const input = document.querySelector('#password');
const msg = document.querySelector('#login-msg');
const continuation = new URLSearchParams(location.search).get('continue');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  msg.textContent = '';
  try {
    const res = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: input.value, ...(continuation && { continue: continuation }) }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      location.replace(data.continue ?? `/${location.hash}`);
      return;
    }
    msg.textContent = data.error || 'Signing in did not work. Please try again.';
    input.select();
  } catch {
    msg.textContent = 'The app cannot be reached right now. Check the internet connection and try again.';
  } finally {
    button.disabled = false;
  }
});
