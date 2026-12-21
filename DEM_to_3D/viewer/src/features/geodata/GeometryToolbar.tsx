import type { ReactNode } from 'react';
import type { Locale } from '../../types/dear';
import { UiIcon } from '../../shared/ui/UiIcon';
import type { GeometryMode, useGeometryEditor } from './useGeometryEditor';

type Props = {
  locale: Locale;
  editor: ReturnType<typeof useGeometryEditor>;
  busy: boolean;
  picking?: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  hasSelection: boolean;
  fieldAreaName?: string;
  drawingLabel?: string;
  snapping: boolean;
  onSnap: (enabled: boolean) => void;
  onStart: (mode: GeometryMode) => void;
  onFinish: () => void;
  onCancel: () => void;
  /** Back button and title, kept on the same row as the tools. */
  leading?: ReactNode;
};
export function GeometryToolbar({
  locale,
  editor,
  busy,
  picking = false,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  hasSelection,
  fieldAreaName,
  drawingLabel,
  snapping,
  onSnap,
  onStart,
  onFinish,
  onCancel,
  leading
}: Props): JSX.Element {
  const t = (vi: string, en: string) => (locale === 'vi' ? vi : en);
  return (
    <div
      className="geodata-workbench-toolbar"
      aria-label={t('Công cụ GIS', 'GIS tools')}
    >
      {leading}
      <div className="geodata-tool-group">
        <button
          className="icon-button"
          aria-label={t('Chọn đối tượng GIS', 'Select GIS feature')}
          title={t('Chọn đối tượng GIS', 'Select GIS feature')}
          aria-pressed={!editor.active && !picking}
          onClick={onCancel}
        >
          <UiIcon name="pointer" />
        </button>
        {hasSelection && (
          <button
            className="icon-button"
            aria-label={t('Sửa ranh giới', 'Edit boundary')}
            title={t('Sửa ranh giới', 'Edit boundary')}
            aria-pressed={editor.mode === 'edit'}
            disabled={busy || editor.active}
            onClick={() => onStart('edit')}
          >
            <UiIcon name="edit" />
          </button>
        )}
      </div>
      <div className="geodata-tool-group">
        <button
          className="icon-button"
          aria-label={t('Hoàn tác GIS', 'Undo GIS')}
          title={t('Hoàn tác GIS', 'Undo GIS')}
          disabled={!(editor.active ? editor.canUndo : canUndo) || busy}
          onClick={editor.active ? editor.undo : onUndo}
        >
          <UiIcon name="undo" />
        </button>
        <button
          className="icon-button"
          aria-label={t('Làm lại GIS', 'Redo GIS')}
          title={t('Làm lại GIS', 'Redo GIS')}
          disabled={!(editor.active ? editor.canRedo : canRedo) || busy}
          onClick={editor.active ? editor.redo : onRedo}
        >
          <UiIcon name="redo" />
        </button>
      </div>
      <div className="geodata-tool-group" hidden={!editor.active}>
        <label className="geodata-snap">
          <input
            type="checkbox"
            checked={snapping}
            onChange={(event) => onSnap(event.target.checked)}
          />
          {t('Hút vào điểm gần', 'Snap to nearby points')}
        </label>
      </div>
      <div className="geodata-drawing-bar" hidden={!editor.active}>
        <strong>
          {drawingLabel ? `${drawingLabel}, ${editor.draft.vertices.length} ${t('đỉnh', 'vertices')}` : fieldAreaName
            ? t('Vùng nghi ảnh hưởng: ', 'Suspected affected area: ') +
              fieldAreaName
            : editor.mode === 'edit'
              ? t('Kéo điểm để sửa ranh giới', 'Drag points to edit boundary')
              : editor.mode === 'rectangle'
                ? t('Hai góc đối diện', 'Two opposite corners')
                : `${editor.draft.vertices.length} ${t('đỉnh', 'vertices')}`}
        </strong>
        <button className="button" onClick={onCancel}>
          {t('Hủy', 'Cancel')}
        </button>
        <button
          className="button primary"
          disabled={
            editor.mode !== 'edit' &&
            editor.draft.vertices.length < (editor.mode === 'rectangle' ? 2 : 3)
          }
          onClick={onFinish}
        >
          {editor.mode === 'edit'
            ? t('Áp dụng', 'Apply')
            : t('Kết thúc', 'Finish')}
        </button>
      </div>
    </div>
  );
}
