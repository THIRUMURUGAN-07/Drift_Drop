import { useEffect, useRef, useState } from 'react';
import { FileArchive, FileText, HardDrive, Trash2, UploadCloud } from 'lucide-react';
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
      const clipboardFiles = event.clipboardData?.files;
      if (clipboardFiles && clipboardFiles.length > 0) {
        event.preventDefault();
        handleFiles(clipboardFiles);
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [enablePaste, disabled, onAddFiles]);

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
            padding: '0.7rem',
            borderRadius: '10px',
            background: '#171717',
            border: '1px solid #333333',
            color: '#FFFFFF',
            marginBottom: '0.75rem',
          }}
        >
          <UploadCloud size={24} />
        </div>
        <p style={{ fontWeight: 600, color: '#FFFFFF', fontSize: '0.94rem' }}>
          Drop files here, click to select, or press Ctrl+V to paste
        </p>
        <p style={{ fontSize: '0.8rem', color: '#737373', marginTop: '0.3rem' }}>
          Supports large installers, archives, and documents — streamed directly between devices
        </p>
      </div>

      {dropWarning && (
        <div className="alert-error" style={{ marginTop: '0.75rem' }}>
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
                color: '#A3A3A3',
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
                    <span style={{ color: '#FFFFFF', flexShrink: 0 }}>
                      {getFileIcon(safeName)}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <p
                        style={{
                          fontSize: '0.87rem',
                          fontWeight: 500,
                          color: '#FFFFFF',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {safeName}
                      </p>
                      <p className="mono" style={{ fontSize: '0.73rem', color: '#737373' }}>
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
                    style={{ padding: '0.4rem', flexShrink: 0 }}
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
