import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:just_audio/just_audio.dart';
import 'package:record/record.dart';
import 'package:video_player/video_player.dart';

import 'api.dart';

class _Msg {
  _Msg(this.role, [this.text = '', this.image]);
  final String role; // user | assistant
  String text;
  final NamedBytes? image; // what the user attached
  String? status; // "Listening to your voice note…" while the server works, before tokens arrive
  List<Map<String, dynamic>> citations = [];
  bool streaming = false;
}

class ChatPage extends StatefulWidget {
  const ChatPage({super.key, required this.api});
  final Api api;

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> {
  final input = TextEditingController();
  final scroll = ScrollController();
  final recorder = AudioRecorder();
  final messages = <_Msg>[];
  String? conversationId; // set by the server's "meta" event, sent back on follow-ups
  NamedBytes? attached;
  // Documents the questions are about (id -> filename). Empty = search everything. Kept until changed, across chats.
  Map<String, String> scope = {};
  bool busy = false;
  bool recording = false;

  @override
  void dispose() {
    input.dispose();
    scroll.dispose();
    recorder.dispose();
    super.dispose();
  }

  Future<void> pickImage() async {
    final file = await FilePicker.pickFile(type: FileType.custom, allowedExtensions: ['png', 'jpg', 'jpeg']);
    if (file == null) return;
    final bytes = await file.readAsBytes(); // read first: setState callbacks must be synchronous
    setState(() => attached = (name: file.name, bytes: bytes));
  }

  Future<void> chooseSources() async {
    final List<Map<String, dynamic>> docs;
    try {
      docs = (await widget.api.listDocuments()).where((d) => d['status'] == 'ready').toList();
    } catch (e) {
      return _show('$e');
    }
    if (!mounted) return;
    final picked = await showDialog<Map<String, String>>(
      context: context,
      builder: (_) => _SourcesDialog(docs, Map.of(scope)),
    );
    if (picked != null) setState(() => scope = picked);
  }

  // Tap to start recording, tap again to stop and send the voice note.
  Future<void> toggleRecording() async {
    if (!recording) {
      if (!await recorder.hasPermission()) return _show('Microphone permission was denied.');
      // 16 kHz mono WAV: exactly what Whisper wants, and every browser can record it (no codec differences).
      await recorder.start(const RecordConfig(encoder: AudioEncoder.wav, sampleRate: 16000, numChannels: 1), path: '');
      setState(() => recording = true);
      return;
    }
    final url = await recorder.stop(); // on web: a blob: URL holding the recording in memory
    setState(() => recording = false);
    if (url == null) return;
    // shortcut: the blob URL is never revoked (~32 KB per second of audio stays in memory until reload).
    final bytes = (await http.get(Uri.parse(url))).bodyBytes;
    await send(voice: (name: 'voice-note.wav', bytes: bytes));
  }

  Future<void> send({NamedBytes? voice}) async {
    final text = input.text.trim();
    if ((text.isEmpty && attached == null && voice == null) || busy) return;
    final image = attached;
    input.clear();
    final mine = _Msg('user', voice != null ? [text, '🎤 …'].where((s) => s.isNotEmpty).join(' ') : text, image);
    final reply = _Msg('assistant')..streaming = true;
    setState(() {
      messages
        ..add(mine)
        ..add(reply);
      attached = null;
      busy = true;
    });
    try {
      await for (final e in widget.api.chat(text, conversationId: conversationId, image: image, audio: voice, documentIds: scope.keys.toList())) {
        switch (e.event) {
          case 'status':
            reply.status = e.data['text'] as String;
          case 'transcript': // what the server heard: show it in place of the placeholder
            mine.text = [text, '🎤 “${e.data['text']}”'].where((s) => s.isNotEmpty).join(' ');
          case 'meta':
            conversationId = e.data['conversationId'] as String;
          case 'token':
            reply.text += e.data['t'] as String;
          case 'done':
            reply.citations = (e.data['citations'] as List).cast<Map<String, dynamic>>();
          case 'error':
            reply.text += '\n⚠️ ${e.data['message']}';
        }
        if (!mounted) return;
        setState(() {});
        _scrollToEnd();
      }
    } catch (e) {
      reply.text = '⚠️ $e';
    } finally {
      if (mounted) setState(() => reply.streaming = busy = false);
    }
  }

  void _show(String message) =>
      mounted ? ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message))) : null;

  void _scrollToEnd() => WidgetsBinding.instance.addPostFrameCallback((_) {
        if (scroll.hasClients) scroll.jumpTo(scroll.position.maxScrollExtent);
      });

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(
          title: const Text('Chat'),
          actions: [
            IconButton(
              tooltip: 'New chat',
              icon: const Icon(Icons.add_comment_outlined),
              onPressed: busy
                  ? null
                  : () => setState(() {
                        messages.clear();
                        conversationId = null; // next message starts a new conversation on the server
                      }),
            ),
          ],
        ),
        body: Column(children: [
          Expanded(
            child: messages.isEmpty
                ? const Center(child: Text('Ask about your documents: type, attach a photo, or record a voice question.'))
                : ListView.builder(
                    controller: scroll,
                    padding: const EdgeInsets.all(16),
                    itemCount: messages.length,
                    itemBuilder: (_, i) => _Bubble(messages[i]),
                  ),
          ),
          SafeArea(
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                if (scope.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: Wrap(spacing: 6, runSpacing: 6, crossAxisAlignment: WrapCrossAlignment.center, children: [
                      const Text('Only searching:'),
                      for (final MapEntry(key: id, value: name) in scope.entries)
                        InputChip(
                          label: Text(name),
                          onDeleted: () => setState(() => scope = Map.of(scope)..remove(id)),
                          deleteButtonTooltipMessage: 'Stop limiting to $name',
                        ),
                    ]),
                  ),
                if (attached case final img?)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: InputChip(
                      avatar: ClipRRect(borderRadius: BorderRadius.circular(4), child: Image.memory(img.bytes, fit: BoxFit.cover)),
                      label: Text(img.name),
                      onDeleted: () => setState(() => attached = null),
                      deleteButtonTooltipMessage: 'Remove image',
                    ),
                  ),
                Row(children: [
                  IconButton(
                    tooltip: 'Choose which documents to ask about',
                    isSelected: scope.isNotEmpty,
                    icon: const Icon(Icons.library_books_outlined),
                    selectedIcon: Icon(Icons.library_books, color: Theme.of(context).colorScheme.primary),
                    onPressed: busy ? null : chooseSources,
                  ),
                  IconButton(
                    tooltip: 'Attach an image',
                    icon: const Icon(Icons.add_photo_alternate_outlined),
                    onPressed: busy || recording ? null : pickImage,
                  ),
                  IconButton(
                    tooltip: recording ? 'Stop and send voice question' : 'Record a voice question',
                    isSelected: recording,
                    icon: const Icon(Icons.mic_none),
                    selectedIcon: Icon(Icons.stop_circle, color: Theme.of(context).colorScheme.error),
                    onPressed: busy ? null : toggleRecording,
                  ),
                  const SizedBox(width: 4),
                  Expanded(
                    child: TextField(
                      controller: input,
                      textInputAction: TextInputAction.send,
                      onSubmitted: (_) => send(),
                      decoration: InputDecoration(
                        hintText: recording ? 'Recording… tap ■ to send' : 'Ask about your documents…',
                        border: const OutlineInputBorder(),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton.filled(tooltip: 'Send', icon: const Icon(Icons.send), onPressed: busy || recording ? null : send),
                ]),
              ]),
            ),
          ),
        ]),
      );
}

/// Checklist of ready documents. Returns the chosen id -> filename map, or null on Cancel.
class _SourcesDialog extends StatefulWidget {
  const _SourcesDialog(this.docs, this.selected);
  final List<Map<String, dynamic>> docs;
  final Map<String, String> selected;

  @override
  State<_SourcesDialog> createState() => _SourcesDialogState();
}

class _SourcesDialogState extends State<_SourcesDialog> {
  late final selected = widget.selected;

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: const Text('Ask about these documents'),
        content: SizedBox(
          width: 420,
          child: widget.docs.isEmpty
              ? const Text('No ready documents yet. Upload some on the Documents page.')
              : ListView(shrinkWrap: true, children: [
                  for (final d in widget.docs)
                    CheckboxListTile(
                      value: selected.containsKey(d['id']),
                      title: Text(d['filename'] as String),
                      subtitle: Text(d['modality'] as String),
                      onChanged: (on) => setState(() => on!
                          ? selected[d['id'] as String] = d['filename'] as String
                          : selected.remove(d['id'])),
                    ),
                ]),
        ),
        actions: [
          TextButton(onPressed: () => setState(selected.clear), child: const Text('All documents')),
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(context, selected), child: const Text('Done')),
        ],
      );
}

class _Bubble extends StatelessWidget {
  const _Bubble(this.msg);
  final _Msg msg;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final isUser = msg.role == 'user';
    return Align(
      alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 640),
        child: Container(
          margin: const EdgeInsets.symmetric(vertical: 6),
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: isUser ? scheme.primaryContainer : scheme.surfaceContainerHighest,
            borderRadius: BorderRadius.circular(12),
          ),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
            if (msg.image case final img?)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(8),
                  child: Image.memory(img.bytes, height: 160, semanticLabel: 'Attached image ${img.name}'),
                ),
              ),
            if (msg.text.isEmpty && msg.streaming)
              Row(mainAxisSize: MainAxisSize.min, children: [
                const SizedBox.square(dimension: 16, child: CircularProgressIndicator(strokeWidth: 2)),
                const SizedBox(width: 8),
                Text(msg.status ?? 'Thinking…', style: TextStyle(color: scheme.onSurfaceVariant)),
              ])
            else if (msg.text.isNotEmpty)
              SelectableText(msg.text),
            if (msg.citations.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Wrap(spacing: 6, runSpacing: 6, children: [
                  for (final c in msg.citations)
                    ActionChip(
                      avatar: switch (c) {
                        {'kind': 'image'} => ClipRRect(
                            borderRadius: BorderRadius.circular(4),
                            child: Image.network(fileUrl(c['mediaPath'] as String), fit: BoxFit.cover),
                          ),
                        {'modality': 'video'} => const Icon(Icons.movie_outlined, size: 16),
                        {'startMs': num _} => const Icon(Icons.graphic_eq, size: 16),
                        _ => const Icon(Icons.description_outlined, size: 16),
                      },
                      label: Text('[${c['n']}] ${c['filename']}${c['startMs'] is num ? ' @ ${formatMs(c['startMs'] as num)}' : ''}'),
                      tooltip: 'Show the source',
                      onPressed: () => showDialog<void>(context: context, builder: (_) => _SourceDialog(c)),
                    ),
                ]),
              ),
          ]),
        ),
      ),
    );
  }
}

/// A citation's source: the passage text, plus the picture (images) or a player starting at the cited second (audio).
class _SourceDialog extends StatefulWidget {
  const _SourceDialog(this.c);
  final Map<String, dynamic> c;

  @override
  State<_SourceDialog> createState() => _SourceDialogState();
}

class _SourceDialogState extends State<_SourceDialog> {
  AudioPlayer? player; // created only for audio citations

  @override
  void dispose() {
    player?.dispose(); // closing the dialog stops playback
    super.dispose();
  }

  Future<void> playFromCitation() async {
    final c = widget.c;
    player ??= AudioPlayer();
    await player!.setUrl(fileUrl(c['mediaPath'] as String));
    await player!.seek(Duration(milliseconds: (c['startMs'] as num).toInt()));
    player!.play(); // not awaited: it completes when playback ends
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final c = widget.c;
    final isVideo = c['modality'] == 'video' && c['startMs'] is num;
    final isAudio = !isVideo && c['startMs'] is num && c['mediaPath'] != null;
    return AlertDialog(
      title: Text('[${c['n']}] ${c['filename']}'),
      content: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          // documentPath = the video itself (for a frame, mediaPath is just the frame's JPEG)
          if (isVideo) _VideoAt(fileUrl(c['documentPath'] as String), (c['startMs'] as num).toInt()),
          if (c['kind'] == 'image' && !isVideo)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Image.network(fileUrl(c['mediaPath'] as String), height: 280, semanticLabel: c['filename'] as String),
            ),
          if (isAudio)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: StreamBuilder<PlayerState>(
                stream: player?.playerStateStream,
                builder: (_, snap) => snap.data?.playing == true
                    ? FilledButton.tonalIcon(onPressed: () => player!.pause(), icon: const Icon(Icons.pause), label: const Text('Pause'))
                    : FilledButton.icon(
                        onPressed: playFromCitation,
                        icon: const Icon(Icons.play_arrow),
                        label: Text('Play from ${formatMs(c['startMs'] as num)}'),
                      ),
              ),
            ),
          SelectableText(
            '${switch (c['kind']) { 'image' => 'Caption (what was indexed): ', _ when isAudio || isVideo => 'Transcript: ', _ => '' }}'
            '${c['snippet']}\n\nfound by: ${c['similarity']}',
          ),
        ]),
      ),
      actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Close'))],
    );
  }
}

/// A video cued to the cited moment: loads, seeks to [startMs], and plays when asked.
class _VideoAt extends StatefulWidget {
  const _VideoAt(this.url, this.startMs);
  final String url;
  final int startMs;

  @override
  State<_VideoAt> createState() => _VideoAtState();
}

class _VideoAtState extends State<_VideoAt> {
  late final VideoPlayerController video = VideoPlayerController.networkUrl(Uri.parse(widget.url));
  late final Future<void> ready = video.initialize().then((_) => video.seekTo(Duration(milliseconds: widget.startMs)));

  @override
  void dispose() {
    video.dispose(); // closing the dialog stops playback
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: FutureBuilder<void>(
          future: ready,
          builder: (_, snap) {
            if (snap.hasError) return Text('Could not load the video: ${snap.error}');
            if (snap.connectionState != ConnectionState.done) {
              return const SizedBox(height: 200, child: Center(child: CircularProgressIndicator(semanticsLabel: 'Loading video')));
            }
            return Column(mainAxisSize: MainAxisSize.min, children: [
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 280),
                child: AspectRatio(aspectRatio: video.value.aspectRatio, child: VideoPlayer(video)),
              ),
              const SizedBox(height: 8),
              ValueListenableBuilder<VideoPlayerValue>(
                valueListenable: video,
                builder: (_, v, _) => v.isPlaying
                    ? FilledButton.tonalIcon(onPressed: video.pause, icon: const Icon(Icons.pause), label: Text('Pause at ${formatMs(v.position.inMilliseconds)}'))
                    : FilledButton.icon(
                        onPressed: () async {
                          await video.seekTo(Duration(milliseconds: widget.startMs));
                          await video.play();
                        },
                        icon: const Icon(Icons.play_arrow),
                        label: Text('Play from ${formatMs(widget.startMs)}'),
                      ),
              ),
            ]);
          },
        ),
      );
}
