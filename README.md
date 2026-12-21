# TomaTres

**TomaTres** es una aplicación nativa de escritrito (Electron + TypeScript + React + Vite) diseñada para unificar múltiples asistentes de IA en una sola plataforma.

## Características

- **Agentes en paralelo**: Ejecutar múltiples agentes simultáneamente
- **Orquestación multiagente**: Coordinación entre diferentes asistentes de IA
- **Memoria compartida**: Estado persistente y coordinación entre agentes
- **MCPs (Model Context Protocols)**: Integración con Model Context Protocols
- **Routing inteligente**: Enrutamiento inteligente de tareas entre diferentes proveedores
- **Backup automático**: Sincronización y backup a Google Drive
- **Sistema de skills**: Catálogo extensible de skills para capacidades especializadas

## Stack Tecnológico

- **Electron** - Aplicación de escritorio nativa
- **TypeScript** - TypeScript estricto para seguridad de tipos
- **React** - Interfaz de usuario reactiva
- **Vite** - Build tool rápido y moderno

## Fases de Desarrollo

0. Plan/arquitectura/riesgos ✓
1. Esqueleto, ProviderRegistry, agentes funcionales ✓
2. Multiagente, cola y tablero - 2A en curso
3. Memoria compartida + McpHub
4. Skills, razonamiento adaptativo, router
5. Google Drive sincronización
6. Pulido, pruebas, empaquetado

## Estado Actual

- **Fase 0**: Planificación y arquitectura completada ✓
- **Fase 1**: Esqueleto y providers básicos ✓
- **Fase 2**: Multiagente en desarrollo (scheduler, runners, IPC pendiente)
- **Fases 3-6**: Próximas en la roadmap

## Live Demo

Visita el sitio en: https://mxnugvddia.github.io/TomaTres/

## Licencia

MIT