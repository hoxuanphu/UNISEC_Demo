import { Component, type ErrorInfo, type ReactNode } from 'react';
import { initialLocale } from '../i18n/initialLocale';
import { translator } from '../i18n/translate';
import { storageKeys } from '../storage/storageKeys';

/** A failed screen says so and offers a reload; saved records are untouched. */
export class AppBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Screen failed', error, info.componentStack);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const t = translator(initialLocale(window.location.search, () => localStorage.getItem(storageKeys.locale)));
    return (
      <main className="app-failure" role="alert">
        <h1>{t('Màn hình gặp lỗi', 'This screen failed')}</h1>
        <p>{t('Dữ liệu đã lưu vẫn còn.', 'Saved data is kept.')}</p>
        <button type="button" className="button primary" onClick={() => window.location.reload()}>
          {t('Tải lại', 'Reload')}
        </button>
      </main>
    );
  }
}
