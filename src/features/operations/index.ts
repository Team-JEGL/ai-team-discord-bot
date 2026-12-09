/**
 * Phase 5 — operations monitoring: `/server` (#server), `/usage` + `/agents`
 * (#usage) and `/report` + the scheduled daily report (#daily-report).
 * Read-only: these modules only GET official Cezar routes and read local host
 * facts; they never post to Cezar and never run anything derived from Discord input.
 */
import { SlashCommandBuilder } from 'discord.js';
import type { FeatureModule } from '../types.js';
import { createReportFeature } from './report.js';
import { createServerFeature } from './server.js';
import { defaultSystemDeps } from './system.js';
import { createUsageFeature } from './usage.js';

const cmd = (name: string, description: string) => new SlashCommandBuilder().setName(name).setDescription(description).setDMPermission(false).toJSON();

export const serverModule: FeatureModule = {
  name: 'operations-server',
  commands: [cmd('server', '홈서버 상태 (CPU · 메모리 · 디스크 · 온도 · 서비스 · Bot)')],
  help: [
    '• `/server` — 홈서버 CPU·메모리·스왑·디스크(/, $HOME)·CPU 온도·가동 시간·Docker·서비스(cezar, ssh-agent, Bot, cloudflared)·Bot 상태. `#server`에 임계값 초과 경고와 정상화 알림(쿨다운 적용), 하루 1개의 상태 메시지 갱신',
  ],
  componentPrefixes: [],
  create: (ctx) => createServerFeature(ctx, defaultSystemDeps()),
};

export const usageModule: FeatureModule = {
  name: 'operations-usage',
  commands: [
    cmd('usage', '에이전트 사용 한도 상태 (Cezar 데이터 + Codex·Claude Code·agy 구독 한도)'),
    cmd('agents', '에이전트 연결 상태와 실행 중 태스크'),
  ],
  help: [
    '• `/usage` — Claude Code·Codex·Antigravity 연결 상태, Cezar가 기록한 사용 한도(재개 예정 시각 포함)와 실행 중 태스크의 사용률 창. 토큰 사용량·잔여 한도는 **확인 불가 (Cezar 0.20.0 API 미제공)**. 한도 도달/해제·연결 상태 변경만 `#usage`에 알림',
    '• `/usage` 구독 한도 — Codex(`codex app-server` account/rateLimits/read)·Antigravity(`agy usage --json`)의 5시간·주간·모델 그룹별 사용률/잔여율, 프로그레스 바, 초기화 시각(KST)과 남은 시간, 마지막 조회 시각. Claude Code는 Cezar 태스크 기록(rate_limit_event)·상태줄 관측값을 관측 시각·유효 여부와 함께 표시(초기화 지난 값은 만료). 조회 실패는 **UNKNOWN**(마지막 성공 캐시는 별도 표시)',
    '• `/agents` — 에이전트별 연결 상태와 실행 중 태스크',
  ],
  componentPrefixes: [],
  create: (ctx) => createUsageFeature(ctx),
};

export const reportModule: FeatureModule = {
  name: 'operations-report',
  commands: [cmd('report', '최근 24시간 일일 보고 (지금 생성)')],
  help: [
    '• `/report` — 최근 24시간 완료/진행/실패 태스크, 생성·병합 PR, 승인 대기, 미답변 질문, 프로젝트별 진행, 에이전트 상태, 다음 계획(대기열 기준, 없으면 확인 불가). 매일 설정 시각(기본 22:00 Asia/Seoul)에 `#daily-report`로 1회 자동 발송',
  ],
  componentPrefixes: [],
  create: (ctx) => createReportFeature(ctx),
};

export const operationsModules: FeatureModule[] = [serverModule, usageModule, reportModule];
