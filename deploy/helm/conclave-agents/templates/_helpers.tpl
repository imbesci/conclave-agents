{{- define "conclave-agents.env" -}}
- { name: AWS_REGION, value: {{ .Values.aws.region | quote }} }
- { name: TEMPORAL_ADDRESS, value: {{ .Values.temporal.address | quote }} }
- { name: TEMPORAL_NAMESPACE, value: {{ .Values.temporal.namespace | quote }} }
- { name: CONCLAVE_TASK_QUEUE, value: {{ .Values.temporal.taskQueue | quote }} }
{{- if .Values.temporal.kmsKeyId }}
- { name: CONCLAVE_TEMPORAL_KMS_KEY_ID, value: {{ .Values.temporal.kmsKeyId | quote }} }
{{- end }}
- { name: CONCLAVE_SESSION_URL, value: {{ .Values.core.sessionUrl | quote }} }
- { name: CONCLAVE_BROKER_URL, value: {{ .Values.core.brokerUrl | quote }} }
- { name: CONCLAVE_MCP_SERVERS, value: {{ .Values.mcpServers | nospace | quote }} }
- { name: CONCLAVE_AGENTS_DB_URL, value: {{ .Values.db.url | quote }} }
- { name: CONCLAVE_AGENTS_DB_IAM, value: {{ ternary "1" "0" .Values.db.iamAuth | quote }} }
- { name: CONCLAVE_SERVICE_AUTH, value: k8s }
- { name: CONCLAVE_PROJECTED_TOKEN, value: /var/run/secrets/conclave/token }
- { name: OTEL_EXPORTER_OTLP_ENDPOINT, value: {{ .Values.otel.endpoint | quote }} }
{{- end -}}

{{- define "conclave-agents.volumes" -}}
- { name: tmp, emptyDir: {} }
- name: conclave-token
  projected:
    sources:
      - serviceAccountToken: { audience: conclave-internal, expirationSeconds: 3600, path: token }
{{- end -}}
