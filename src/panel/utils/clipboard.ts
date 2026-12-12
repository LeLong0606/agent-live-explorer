export function formatAbsolutePath(workspaceRoot: string | null, relPath: string): string {
  if (!workspaceRoot) return relPath;
  const usesBackslash = workspaceRoot.includes('\\') || /^[A-Za-z]:/.test(workspaceRoot);
  const cleanRoot = workspaceRoot.replace(/[\\/]+$/, '');
  const cleanRel = relPath.replace(/^[\\/]+/, '');
  if (!cleanRel) return cleanRoot;
  if (usesBackslash) {
    return `${cleanRoot.replace(/\//g, '\\')}\\${cleanRel.replace(/\//g, '\\')}`;
  }
  return `${cleanRoot.replace(/\\/g, '/')}/${cleanRel.replace(/\\/g, '/')}`;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback to textarea execCommand when Permissions-Policy blocks Clipboard API
  }

  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return ok;
}
