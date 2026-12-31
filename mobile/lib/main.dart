import 'dart:async';
import 'dart:ui';

import 'package:audio_session/audio_session.dart';
import 'package:flutter/material.dart';
import 'package:myokr_mobile/src/okr_storage.dart';
import 'package:myokr_mobile/src/pomodoro_storage.dart';
import 'package:myokr_mobile/src/providers/storage_provider.dart';
import 'package:myokr_mobile/src/rust/frb_generated.dart';
import 'package:myokr_mobile/src/screens/main_layout.dart';
import 'package:myokr_mobile/src/services/background_timer_manager.dart';
import 'package:myokr_mobile/src/services/focus_music.dart';
import 'package:myokr_mobile/src/storage/automerge_store.dart';
import 'package:myokr_mobile/src/theme.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await RustLib.init();
  await BackgroundTimerManager.initialize();

  // Configure the audio session for background playback so focus music keeps
  // playing through a locked screen / backgrounded focus session (ADR-0005).
  try {
    final session = await AudioSession.instance;
    await session.configure(const AudioSessionConfiguration.music());
  } catch (_) {
    // Audio session unavailable in this environment; non-fatal.
  }

  final store = AutomergeStore();
  final okrStorage = OkrStorage(store: store);
  final pomodoroStorage = PomodoroStorage(store: store);
  final provider =
      StorageProvider(okrStorage: okrStorage, pomodoroStorage: pomodoroStorage);
  provider.focusMusic = FocusMusicController(JustAudioFocusMusicPlayer());

  runApp(MyApp(provider: provider));
}

class MyApp extends StatefulWidget {
  final StorageProvider provider;

  const MyApp({super.key, required this.provider});

  @override
  State<MyApp> createState() => _MyAppState();
}

class _MyAppState extends State<MyApp> {
  late final AppLifecycleListener _lifecycleListener;

  @override
  void initState() {
    super.initState();
    _lifecycleListener = AppLifecycleListener(
      onResume: () => widget.provider.resumeSync(),
      onInactive: _handleBackgroundOrFlush,
      onHide: () => widget.provider.pauseSync(),
      onPause: _handleBackgroundOrFlush,
      onDetach: _handleBackgroundOrFlush,
      onExitRequested: () async {
        widget.provider.pauseSync();
        try {
          await widget.provider.flushPendingWrites();
        } catch (e) {
          debugPrint('myOKR: exit queue flush failed: $e');
        }
        return AppExitResponse.exit;
      },
    );
  }

  void _handleBackgroundOrFlush() {
    widget.provider.pauseSync();
    unawaited(
      widget.provider.flushPendingWrites().catchError((Object e) {
        debugPrint('myOKR: lifecycle queue flush failed: $e');
        return false;
      }),
    );
  }

  @override
  void dispose() {
    _lifecycleListener.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'myOKR',
      theme: AppTheme.darkTheme,
      home: MainLayout(provider: widget.provider),
    );
  }
}
