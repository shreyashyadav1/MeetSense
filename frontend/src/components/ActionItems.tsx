import React, { useId, useState } from 'react';
import { AlertCircle, CircleDot, ExternalLink, Loader2 } from 'lucide-react';
import { useRequest } from '../hooks/useRequest';
import { exportActionItems, isGitHubExportConfigured } from '../services/api';
import { getApiErrorMessage, getErrorStatus, type ErrorMessages } from '../services/errors';
import type { ExportedIssue } from '../types';
import './ActionItems.css';

interface ActionItemsProps {
  meetingId: string;
  items: string[];
}

// The key is kept for this tab only, so it is asked for once per visit.
const EXPORT_KEY_STORAGE = 'meetsense.githubExportKey';

const EXPORT_ERRORS: ErrorMessages = {
  fallback: 'Couldn’t file the issues. Try again in a moment.',
  byStatus: {
    401: 'That export key wasn’t accepted. Check it and try again.',
    429: 'Exports are limited to 5 a minute. Wait a moment, then try again.',
    502: 'GitHub didn’t accept the export. Trying again won’t file any item twice.',
    503: 'GitHub export is not configured on this server.',
  },
};

function readStoredKey(): string {
  try {
    return sessionStorage.getItem(EXPORT_KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

function storeKey(key: string | null): void {
  try {
    if (key) sessionStorage.setItem(EXPORT_KEY_STORAGE, key);
    else sessionStorage.removeItem(EXPORT_KEY_STORAGE);
  } catch {
    // Storage can be unavailable (private mode); the key is then asked for each time.
  }
}

/** Only an answer of "configured" shows the export; a failed check hides it. */
function loadExportConfigured(): Promise<boolean> {
  return isGitHubExportConfigured().catch(() => false);
}

function describeResult(repository: string, issues: ExportedIssue[]): string {
  const filed = issues.filter((issue) => issue.created).length;
  const existing = issues.length - filed;
  const parts: string[] = [];
  if (filed > 0) parts.push(`Filed ${String(filed)} new ${filed === 1 ? 'issue' : 'issues'}`);
  if (existing > 0) {
    parts.push(
      `${filed > 0 ? 'reused' : 'Reused'} ${String(existing)} already filed ${existing === 1 ? 'issue' : 'issues'}`,
    );
  }
  return `${parts.join(' and ')} in ${repository}.`;
}

const PlainList: React.FC<{ items: string[] }> = ({ items }) => (
  <ul className="insight__list">
    {items.map((item, i) => (
      <li key={i}>{item}</li>
    ))}
  </ul>
);

/**
 * The meeting's action items. When the server has GitHub export configured,
 * each item can be chosen and filed as an issue; the server never files the
 * same item twice, so exporting again only links the existing issues.
 */
export const ActionItems: React.FC<ActionItemsProps> = ({ meetingId, items }) => {
  const exportCheck = useRequest('github-export', loadExportConfigured);
  const exportEnabled = exportCheck.status === 'success' && exportCheck.data;

  const [selected, setSelected] = useState<ReadonlySet<number>>(() => new Set());
  const [exported, setExported] = useState<ReadonlyMap<number, ExportedIssue>>(() => new Map());
  const [keyInput, setKeyInput] = useState('');
  const [needsKey, setNeedsKey] = useState(() => readStoredKey() === '');
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const keyFieldId = useId();
  const hintId = useId();

  if (items.length === 0) {
    return <p className="insight__empty">No action items came up.</p>;
  }
  if (!exportEnabled) return <PlainList items={items} />;

  const toggle = (index: number) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const key = needsKey ? keyInput.trim() : readStoredKey();
    if (!key) {
      setNeedsKey(true);
      setError('Enter the export key to file issues.');
      return;
    }
    const indexes = [...selected].sort((a, b) => a - b);
    setIsExporting(true);
    setError(null);
    setResult(null);
    try {
      const response = await exportActionItems(meetingId, indexes, key);
      storeKey(key);
      setNeedsKey(false);
      setKeyInput('');
      // Issues come back in the order the indexes were sent.
      setExported((current) => {
        const next = new Map(current);
        response.issues.forEach((issue, i) => next.set(indexes[i], issue));
        return next;
      });
      setSelected(new Set());
      setResult(describeResult(response.repository, response.issues));
    } catch (err) {
      if (getErrorStatus(err) === 401) {
        storeKey(null);
        setNeedsKey(true);
      }
      setError(getApiErrorMessage(err, EXPORT_ERRORS));
    } finally {
      setIsExporting(false);
    }
  };

  const count = selected.size;

  return (
    <form className="action-items" onSubmit={(event) => void submit(event)} aria-describedby={hintId}>
      <ul className="action-items__list">
        {items.map((item, index) => {
          const issue = exported.get(index);
          return (
            <li key={index} className="action-items__item">
              <label className="action-items__choice">
                <input
                  type="checkbox"
                  checked={selected.has(index)}
                  onChange={() => toggle(index)}
                  disabled={isExporting}
                />
                <span>{item}</span>
              </label>
              {issue && (
                <a
                  className="action-items__issue"
                  href={issue.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Issue ${String(issue.number)}${issue.created ? '' : ', filed earlier'} (opens in a new tab)`}
                >
                  #{issue.number}
                  {!issue.created && <span className="action-items__earlier">filed earlier</span>}
                  <ExternalLink size={14} aria-hidden="true" />
                </a>
              )}
            </li>
          );
        })}
      </ul>

      <div className="action-items__export">
        <p className="action-items__hint" id={hintId}>
          Choose the items to file as GitHub issues. An item that was filed before is linked, not
          filed again.
        </p>
        {needsKey && (
          <div className="field action-items__key">
            <label className="field__label" htmlFor={keyFieldId}>
              Export key
            </label>
            <input
              id={keyFieldId}
              className="field__input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={keyInput}
              onChange={(event) => setKeyInput(event.target.value)}
              disabled={isExporting}
            />
          </div>
        )}
        <button
          type="submit"
          className="button button--secondary button--small"
          disabled={count === 0 || isExporting}
        >
          {isExporting ? (
            <Loader2 size={16} className="spin" aria-hidden="true" />
          ) : (
            <CircleDot size={16} aria-hidden="true" />
          )}
          {count === 0
            ? 'File as GitHub issues'
            : `File ${String(count)} as GitHub ${count === 1 ? 'issue' : 'issues'}`}
        </button>
      </div>

      {error && (
        <div className="notice notice--danger" role="alert">
          <AlertCircle size={18} aria-hidden="true" />
          <p className="notice__body">{error}</p>
        </div>
      )}
      <p className="action-items__result" role="status">
        {result}
      </p>
    </form>
  );
};
