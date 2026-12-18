import React, { useEffect, useId, useRef } from 'react';

export interface FormProblem {
  /** The id of the field the problem is about. Without one the message is shown as plain text. */
  fieldId?: string;
  message: string;
}

interface ErrorSummaryProps {
  problems: FormProblem[];
  /** Goes up by one on every failed submit, so the summary takes focus again each time. */
  attempt: number;
}

/**
 * "There is a problem" with one link to each field that needs fixing. It takes
 * focus when a submit fails, and while it shows the page title starts with
 * "Error: ". The text beside each field is the same text as the link.
 */
export const ErrorSummary: React.FC<ErrorSummaryProps> = ({ problems, attempt }) => {
  const ref = useRef<HTMLDivElement>(null);
  const headingId = useId();

  useEffect(() => {
    if (problems.length > 0) ref.current?.focus();
    // Only a new failed submit moves focus; edits to the list do not.
  }, [attempt]);

  useEffect(() => {
    if (problems.length === 0) return;
    const original = document.title;
    if (!original.startsWith('Error: ')) document.title = `Error: ${original}`;
    return () => { document.title = original; };
  }, [problems.length > 0]);

  if (problems.length === 0) return null;

  return (
    <div ref={ref} className="error-summary" tabIndex={-1} aria-labelledby={headingId}>
      <div role="alert">
        <h3 id={headingId}>There is a problem</h3>
        <ul>
          {problems.map((problem) => (
            <li key={`${problem.fieldId ?? ''}${problem.message}`}>
              {problem.fieldId ? (
                <a
                  href={`#${problem.fieldId}`}
                  onClick={(event) => {
                    event.preventDefault();
                    document.getElementById(problem.fieldId as string)?.focus();
                  }}
                >
                  {problem.message}
                </a>
              ) : (
                problem.message
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
};
