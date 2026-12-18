import { useEffect, useRef, useState } from 'react';
import { ClipboardPaste, FileArchive, FileText, HardDrive, Trash2, UploadCloud } from 'lucide-react';
import { formatBytes, sanitizeFileName } from '../utils/fileChunker.js';

const getExtensionBadge = (fileName) => {
  const parts = fileName.split('.');
  if (parts.length < 2) return 'BIN';
  return parts.pop().slice(0, 6).toUpperCase();
};

const getFileIcon = (fileName) => {
  const ext = fileName.split('.').pop()?.toLowerCase();
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return <FileArchive size={16} />;
  if (['iso', 'exe', 'msi', 'dmg', 'pkg', 'bin'].includes(ext)) return <HardDrive size={16} />;
  return <FileText size={16} />;
};

const mimeToExtension = (mimeType) => {
  const map = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'application/zip': 'zip',
  };
  return map[mimeType] || 'bin';
};

const formatPasteTimestamp = () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
};

const normalizePastedFile = (file) => {
  const stamp = formatPasteTimestamp();
  const isGenericImage =
    file.type?.startsWith('image/') &&
    (!file.name || file.name === 'image.png' || file.name === 'blob');

  if (isGenericImage) {
    const ext = mimeToExtension(file.type);
    return new File([file], `pasted-screenshot-${stamp}.${ext}`, { type: file.type });
  }
  if (!file.name || file.name === 'blob') {
    const ext = mimeToExtension(file.type);
    return new File([file], `pasted-file-${stamp}.${ext}`, { type: file.type || 'application/octet-stream' });
  }
  return file;
};

const FileDropzone = ({ files, onAddFiles, onRemoveFile, disabled, enablePaste = true }) => {
  const inputRef = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [dropWarning, setDropWarning] = useState('');

  const totalSize = files.reduce((sum, file) => sum + file.size, 0);

  const handleFiles = (fileList) => {
    if (!fileList || fileList.length === 0 || disabled) return;
    const incoming = Array.from(fileList);
    const nonEmpty = incoming.filter((f) => f.size > 0);
    if (nonEmpty.length < incoming.length) {
      setDropWarning('Empty (0 B) files cannot be transferred and were skipped.');
    } else {
      setDropWarning('');
    }
    if (nonEmpty.length > 0) {
      onAddFiles(nonEmpty);
    }
  };

  useEffect(() => {
    if (!enablePaste || disabled) return undefined;

    const handlePaste = (event) => {
      const target = event.target;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) {
        return;
      }
      const clipboardFiles = event.clipboardData?.files;
      if (clipboardFiles && clipboardFiles.length > 0) {
        event.preventDefault();
        handleFiles(Array.from(clipboardFiles).map(normalizePastedFile));
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [enablePaste, disabled, onAddFiles]);

  const handlePasteButton = async (e) => {
    e.stopPropagation();
    if (disabled) return;
    setDropWarning('');

    try {
      if (navigator.clipboard && typeof navigator.clipboard.read === 'function') {
        const items = await navigator.clipboard.read();
        const extracted = [];
        for (const item of items) {
          const fileType =
            item.types.find((t) => !t.startsWith('text/')) ||
            item.types.find((t) => t === 'text/plain');
          if (!fileType) continue;
          const blob = await item.getType(fileType);
          if (blob && blob.size > 0) {
            const ext = mimeToExtension(fileType);
            const stamp = formatPasteTimestamp();
            const prefix = fileType.startsWith('image/') ? 'pasted-screenshot' : 'pasted-file';
            extracted.push(
              new File([blob], `${prefix}-${stamp}.${ext}`, { type: fileType })
            );
          }
        }
        if (extracted.length > 0) {
          handleFiles(extracted);
          return;
        }
      }
      setDropWarning('No file found in clipboard. Copy a file or screenshot and press Ctrl+V.');
    } catch {
      setDropWarning('Clipboard access blocked by browser — press Ctrl+V (or Cmd+V) directly to paste.');
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setDragging(false);
    handleFiles(e.dataTransfer.files);
  };

  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        className={`dropzone ${dragging ? 'dragging' : ''}`}
        onClick={() => !disabled && inputRef.current?.click()}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && !disabled) {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          disabled={disabled}
          onChange={(e) => {
            handleFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <div
          style={{
            display: 'inline-flex',
            padding: '0.75rem',
            borderRadius: '9999px',
            background: '#080E1E',
            color: '#DEDCDC',
            marginBottom: '0.75rem',
            boxShadow: '0 8px 18px rgba(8, 14, 30, 0.22)',
          }}
        >
          <UploadCloud size={22} />
        </div>
        <p style={{ fontWeight: 600, color: '#080E1E', fontSize: '0.94rem' }}>
          Drop files here, click to browse, or press Ctrl+V to paste
        </p>
        <p style={{ fontSize: '0.8rem', color: '#4E4B4B', marginTop: '0.3rem' }}>
          Supports large installers, archives, and documents — streamed directly between devices
        </p>

        {enablePaste && (
          <div style={{ marginTop: '0.9rem', display: 'flex', justifyContent: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-secondary"
              disabled={disabled}
              onClick={handlePasteButton}
              style={{ padding: '0.42rem 0.9rem', fontSize: '0.78rem' }}
            >
              <ClipboardPaste size={14} />
              <span>Paste File</span>
            </button>
          </div>
        )}
      </div>

      {dropWarning && (
        <div className="alert-info" style={{ marginTop: '0.75rem' }}>
          {dropWarning}
        </div>
      )}

      {files.length > 0 && (
        <div style={{ marginTop: '1rem' }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              fontSize: '0.78rem',
              color: '#252A36',
              marginBottom: '0.5rem',
            }}
          >
            <span className="mono">
              {files.length} {files.length === 1 ? 'FILE' : 'FILES'} QUEUED
            </span>
            <span className="mono">TOTAL: {formatBytes(totalSize)}</span>
          </div>

          <div className="file-list">
            {files.map((file, idx) => {
              const safeName = sanitizeFileName(file.name);
              return (
                <div key={`${safeName}-${file.size}-${idx}`} className="file-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.7rem', minWidth: 0 }}>
                    <span style={{ color: '#080E1E', flexShrink: 0 }}>
                      {getFileIcon(safeName)}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <p
                        style={{
                          fontSize: '0.87rem',
                          fontWeight: 600,
                          color: '#080E1E',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {safeName}
                      </p>
                      <p className="mono" style={{ fontSize: '0.73rem', color: '#4E4B4B' }}>
                        {getExtensionBadge(safeName)} · {formatBytes(file.size)} ·{' '}
                        {file.type || 'application/octet-stream'}
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={disabled}
                    onClick={() => onRemoveFile(idx)}
                    aria-label={`Remove ${safeName}`}
                    style={{ padding: '0.35rem 0.6rem', flexShrink: 0 }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export default FileDropzone;
