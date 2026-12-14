import { useRef, useState } from 'react';
import { FileArchive, FileText, HardDrive, Trash2, UploadCloud } from 'lucide-react';
import { formatBytes } from '../utils/fileChunker.js';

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

const FileDropzone = ({ files, onAddFiles, onRemoveFile, disabled }) => {
  const inputRef = useRef(null);
  const [dragging, setDragging] = useState(false);

  const totalSize = files.reduce((sum, file) => sum + file.size, 0);

  const handleFiles = (fileList) => {
    if (!fileList || fileList.length === 0 || disabled) return;
    onAddFiles(Array.from(fileList));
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
            borderRadius: '12px',
            background: 'rgba(16, 185, 129, 0.1)',
            border: '1px solid rgba(52, 211, 153, 0.25)',
            color: '#34D399',
            marginBottom: '0.75rem',
          }}
        >
          <UploadCloud size={26} />
        </div>
        <p style={{ fontWeight: 600, color: '#ECFDF5', fontSize: '0.95rem' }}>
          Drop files here or click to select
        </p>
        <p style={{ fontSize: '0.8rem', color: '#6B8E7B', marginTop: '0.3rem' }}>
          Supports multi-GB installers, .iso, .zip, .pdf, .docx — streamed directly in 64 KB chunks
        </p>
      </div>

      {files.length > 0 && (
        <div style={{ marginTop: '1rem' }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              fontSize: '0.8rem',
              color: '#86EFAC',
              marginBottom: '0.5rem',
            }}
          >
            <span className="mono">
              {files.length} {files.length === 1 ? 'FILE' : 'FILES'} QUEUED
            </span>
            <span className="mono">TOTAL: {formatBytes(totalSize)}</span>
          </div>

          <div className="file-list">
            {files.map((file, idx) => (
              <div key={`${file.name}-${file.size}-${idx}`} className="file-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.7rem', minWidth: 0 }}>
                  <span style={{ color: '#34D399', flexShrink: 0 }}>
                    {getFileIcon(file.name)}
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <p
                      style={{
                        fontSize: '0.87rem',
                        fontWeight: 500,
                        color: '#ECFDF5',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {file.name}
                    </p>
                    <p className="mono" style={{ fontSize: '0.74rem', color: '#6B8E7B' }}>
                      {getExtensionBadge(file.name)} · {formatBytes(file.size)} ·{' '}
                      {file.type || 'application/octet-stream'}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  className="btn-secondary"
                  disabled={disabled}
                  onClick={() => onRemoveFile(idx)}
                  aria-label={`Remove ${file.name}`}
                  style={{ padding: '0.4rem', flexShrink: 0 }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default FileDropzone;
