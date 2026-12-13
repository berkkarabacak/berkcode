// The SDK and child test servers must never send a fixture key to Anthropic.
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:1';
