// DEV convenience utils

export const isDev = () => import.meta.env.DEV;

export const setDevDebugEnabled = (enabled) => {
  try {
    if (enabled) {
      localStorage.setItem('debug:console', '1');
    } else {
      localStorage.removeItem('debug:console');
    }
  } catch {
    // localStorage unavailable
  }
};

export const devDebug = (...args) => {
  // Only log in dev when explicitly enabled via localStorage flag
  // Enable with: localStorage.setItem('debug:console', '1')
  // Disable with: localStorage.removeItem('debug:console')
  if (!isDev()) return;
  try {
    const enabled = localStorage.getItem('debug:console') === '1';
    if (enabled) console.debug(...args);
  } catch {
    // Fallback if localStorage unavailable
    // Remain silent by default to avoid noisy consoles
  }
};
