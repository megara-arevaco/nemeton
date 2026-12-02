import { Brain } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import "./BrainrotBadge.css";

const labels = {
  es: [
    "Decisión constante",
    "Juego activo",
    "Experiencia mixta",
    "Piloto automático frecuente",
    "Bucle de recompensas dominante",
  ],
  en: [
    "Constant decision-making",
    "Active play",
    "Mixed experience",
    "Frequent autopilot",
    "Reward loop dominates",
  ],
};

export function BrainrotBadge({ gameId }: { gameId: string }) {
  const { i18n } = useTranslation();
  const language = i18n.language.startsWith("es") ? "es" : "en";
  const spanish = language === "es";
  const client = useQueryClient();
  const queryKey = ["brainrot", gameId, language];
  const cached = useQuery({
    queryKey,
    queryFn: () => window.launcher.getBrainrot(gameId, language, false),
    staleTime: Infinity,
  });
  const evaluation = useMutation({
    mutationFn: () => window.launcher.getBrainrot(gameId, language, true),
    onSuccess: (result) => client.setQueryData(queryKey, result),
  });
  const result = cached.data;
  const assessment = typeof result === "object" ? result : null;
  const score = assessment?.score;
  const category = score ? labels[language][score - 1] : null;
  const label = score
    ? `Brainrot ${score}/5 · ${category}`
    : spanish
      ? "Brainrot · Sin evaluar"
      : "Brainrot · Unrated";

  return (
    <details className="brainrot" data-score={score}>
      <summary
        className="brainrot-badge"
        aria-label={label}
        title={
          score && assessment?.summary ? `${label} — ${assessment.summary}` : label
        }
      >
        <Brain size={16} aria-hidden="true" />
        {score ? `${score}/5` : spanish ? "Sin evaluar" : "Unrated"}
      </summary>
      <div className="brainrot-details">
        <strong>{label}</strong>
        {assessment?.mode && <div>{assessment.mode}</div>}
        {assessment?.summary && <p>{assessment.summary}</p>}
        {!score && (
          <>
            <p>
              {spanish
                ? "Envía el título y los metadatos del juego a OpenRouter para evaluarlo."
                : "Send the game title and metadata to OpenRouter for evaluation."}
            </p>
            <button
              type="button"
              disabled={evaluation.isPending || cached.isPending}
              onClick={() => evaluation.mutate()}
            >
              {evaluation.isPending
                ? spanish
                  ? "Evaluando…"
                  : "Evaluating…"
                : spanish
                  ? "Evaluar juego"
                  : "Evaluate game"}
            </button>
          </>
        )}
        <div role="status">
          {result === "missing-key" &&
            (spanish
              ? "Configura OPENROUTER_API_KEY en Windows y reinicia Nemeton."
              : "Set OPENROUTER_API_KEY in Windows and restart Nemeton.")}
          {result === "invalid-key" &&
            (spanish
              ? "OpenRouter ha rechazado la clave. Revisa OPENROUTER_API_KEY y reinicia Nemeton."
              : "OpenRouter rejected the key. Check OPENROUTER_API_KEY and restart Nemeton.")}
          {(evaluation.isError || cached.isError) &&
            (spanish
              ? "No se pudo obtener la evaluación."
              : "Could not retrieve the assessment.")}
        </div>
      </div>
    </details>
  );
}
