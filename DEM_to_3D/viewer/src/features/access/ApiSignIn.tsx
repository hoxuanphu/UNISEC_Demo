import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { ApiHttpError } from '../../repositories/api/apiClient';
import type { AuthRepo } from '../../repositories/contracts';
import { translator } from '../../shared/i18n/translate';
import { LanguageSwitch } from '../../shared/ui/LanguageSwitch';
import type { Locale } from '../../types/dear';
import './access.css';

export type ApiSignInProps = {
  locale: Locale;
  onChangeLocale: (locale: Locale) => void;
  auth: AuthRepo;
  initialError?: string;
};

function formatAuthError(error: unknown, locale: Locale): string {
  const t = translator(locale);
  if (error instanceof ApiHttpError) {
    if (error.status === 401) {
      return t('Email hoặc mật khẩu không đúng.', 'Invalid email or password.');
    }
    if (error.status === 403) {
      return t('Bạn không có quyền thực hiện thao tác này.', 'You do not have permission for this action.');
    }
    if (error.status === 404) {
      return t('Không tìm thấy mã mời hoặc sự cố.', 'Invite code or incident not found.');
    }
    if (error.status === 409) {
      return error.code === 'email_exists'
        ? t('Email này đã được đăng ký.', 'This email is already registered.')
        : t('Dữ liệu bị xung đột hoặc mã mời đã hết hạn.', 'Conflict occurred or invite code is no longer valid.');
    }
    return error.message;
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return t('Không thể kết nối máy chủ xác thực.', 'Could not reach the authentication server.');
}

function incidentTitle(title: [string, string] | string, locale: Locale): string {
  return Array.isArray(title) ? title[locale === 'vi' ? 0 : 1] : title;
}

/**
 * Real authenticated entry screen for `api` mode:
 * email/password sign-in, resident self-registration, incident picker, and invite-code join.
 * Never exposes demo role selectors or falls back to local demo sessions.
 */
export function ApiSignIn({ locale, onChangeLocale, auth, initialError }: ApiSignInProps): JSX.Element {
  const t = translator(locale);
  const authState = useSyncExternalStore(auth.subscribe, auth.snapshot, auth.snapshot);
  const [tab, setTab] = useState<'signin' | 'register'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string>(initialError ?? '');

  const session = authState.session;
  const displayedError = formError || (authState.status === 'error' ? (authState.error ?? '') : '');

  const handleSignIn = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFormError('');
    try {
      await auth.login(email.trim(), password);
    } catch (error) {
      setFormError(formatAuthError(error, locale));
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFormError('');
    try {
      await auth.register({
        fullName: fullName.trim(),
        email: email.trim(),
        password
      });
    } catch (error) {
      setFormError(formatAuthError(error, locale));
    } finally {
      setBusy(false);
    }
  };

  const handleJoinInvite = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !inviteCode.trim()) return;
    setBusy(true);
    setFormError('');
    try {
      const joined = await auth.joinInvite(inviteCode.trim());
      setInviteCode('');
      auth.selectIncident(joined.incidentId);
    } catch (error) {
      setFormError(formatAuthError(error, locale));
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setFormError('');
    await auth.logout();
  };

  if (session) {
    return (
      <main className="demo-entry">
        <section className="demo-signin" aria-labelledby="api-incident-title">
          <header>
            <div className="demo-entry-brand">
              <span className="demo-brand">DEAR</span>
              <LanguageSwitch locale={locale} onChange={onChangeLocale} />
            </div>
            <h1 id="api-incident-title">{t('Chọn sự cố', 'Select incident')}</h1>
            <p>
              {t('Đã đăng nhập:', 'Signed in as:')} <strong>{session.user.fullName || session.user.email}</strong> (
              {session.user.email})
            </p>
          </header>

          {displayedError && (
            <p className="api-auth-error" role="alert">
              {displayedError}
            </p>
          )}

          {session.incidents.length > 0 ? (
            <div className="api-incident-list" role="list" aria-label={t('Sự cố được cấp quyền', 'Assigned incidents')}>
              {session.incidents.map((incident) => (
                <button
                  key={incident.id}
                  type="button"
                  className="api-incident-option"
                  onClick={() => auth.selectIncident(incident.id)}
                >
                  <strong>
                    {incident.code} · {incidentTitle(incident.title, locale)}
                  </strong>
                  <small>
                    {incident.roles.join(', ')} · {t('Phiên bản nguy cơ', 'Hazard rev.')} {incident.hazardRevision}
                  </small>
                </button>
              ))}
            </div>
          ) : (
            <p className="api-auth-hint">
              {t(
                'Tài khoản chưa tham gia sự cố nào. Nhập mã mời để tham gia.',
                'No incidents are assigned to this account yet. Enter an invite code to join.'
              )}
            </p>
          )}

          <form className="api-invite-form" onSubmit={(e) => void handleJoinInvite(e)}>
            <label className="geodata-field">
              {t('Mã mời', 'Invite code')}
              <input
                type="text"
                required
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder={t('Nhập mã mời sự cố', 'Enter incident invite code')}
                autoComplete="off"
              />
            </label>
            <button className="button primary" type="submit" disabled={busy}>
              {busy ? t('Đang tham gia…', 'Joining…') : t('Tham gia sự cố', 'Join incident')}
            </button>
          </form>

          <div className="api-auth-footer">
            <button type="button" className="button" onClick={() => void handleLogout()}>
              {t('Đăng xuất', 'Sign out')}
            </button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="demo-entry">
      <section className="demo-signin" aria-labelledby="api-entry-title">
        <header>
          <div className="demo-entry-brand">
            <span className="demo-brand">DEAR</span>
            <LanguageSwitch locale={locale} onChange={onChangeLocale} />
          </div>
          <h1 id="api-entry-title">
            {t('Thông tin đường và ứng phó thiên tai', 'Road information and disaster response')}
          </h1>
          <p>
            {t(
              'Đăng nhập bằng tài khoản được cấp quyền hoặc đăng ký người dân.',
              'Sign in with an authorized account or register as a resident.'
            )}
          </p>
        </header>

        <div className="api-auth-tabs" role="tablist" aria-label={t('Chế độ xác thực', 'Authentication mode')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'signin'}
            className={tab === 'signin' ? 'button primary' : 'button'}
            onClick={() => {
              setTab('signin');
              setFormError('');
            }}
          >
            {t('Đăng nhập', 'Sign in')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'register'}
            className={tab === 'register' ? 'button primary' : 'button'}
            onClick={() => {
              setTab('register');
              setFormError('');
            }}
          >
            {t('Đăng ký', 'Register')}
          </button>
        </div>

        {displayedError && (
          <p className="api-auth-error" role="alert">
            {displayedError}
          </p>
        )}

        {tab === 'signin' ? (
          <form onSubmit={(e) => void handleSignIn(e)}>
            <label className="geodata-field">
              {t('Email', 'Email')}
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
              />
            </label>
            <label className="geodata-field">
              {t('Mật khẩu', 'Password')}
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
              />
            </label>
            <button className="button primary" type="submit" disabled={busy}>
              {busy ? t('Đang đăng nhập…', 'Signing in…') : t('Đăng nhập', 'Sign in')}
            </button>
          </form>
        ) : (
          <form onSubmit={(e) => void handleRegister(e)}>
            <label className="geodata-field">
              {t('Họ và tên', 'Full name')}
              <input
                type="text"
                required
                maxLength={160}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                autoComplete="name"
              />
            </label>
            <label className="geodata-field">
              {t('Email', 'Email')}
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
              />
            </label>
            <label className="geodata-field">
              {t('Mật khẩu (tối thiểu 8 ký tự)', 'Password (at least 8 characters)')}
              <input
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
              />
            </label>
            <button className="button primary" type="submit" disabled={busy}>
              {busy ? t('Đang đăng ký…', 'Registering…') : t('Tạo tài khoản người dân', 'Create resident account')}
            </button>
          </form>
        )}

        <div className="api-auth-footer">
          <a href={`?workspace=public&lang=${locale}`}>
            {t('Cảnh báo cộng đồng (công khai)', 'Community alerts (public)')}
          </a>
        </div>
      </section>
    </main>
  );
}
