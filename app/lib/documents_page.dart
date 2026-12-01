import 'dart:async';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';

import 'api.dart';

class DocumentsPage extends StatefulWidget {
  const DocumentsPage({super.key, required this.api});
  final Api api;

  @override
  State<DocumentsPage> createState() => _DocumentsPageState();
}

class _DocumentsPageState extends State<DocumentsPage> {
  List<Map<String, dynamic>> docs = [];
  bool uploading = false;
  Timer? poll;

  @override
  void initState() {
    super.initState();
    refresh();
  }

  @override
  void dispose() {
    poll?.cancel();
    super.dispose();
  }

  Future<void> refresh() async {
    try {
      final list = await widget.api.listDocuments();
      if (!mounted) return;
      setState(() => docs = list);
      // Indexing runs in the background on the server: keep polling while anything is still pending.
      poll?.cancel();
      if (list.any((d) => d['status'] == 'pending')) poll = Timer(const Duration(seconds: 1), refresh);
    } catch (e) {
      _show(e);
    }
  }

  Future<void> pickAndUpload() async {
    final file = await FilePicker.pickFile(
      type: FileType.custom,
      allowedExtensions: ['txt', 'md', 'pdf', 'png', 'jpg', 'jpeg', 'mp3', 'm4a', 'wav', 'ogg', 'webm', 'mp4', 'mov', 'mkv'],
    );
    if (file == null) return;
    setState(() => uploading = true);
    try {
      await widget.api.upload(file.name, await file.readAsBytes());
      await refresh();
    } catch (e) {
      _show(e);
    } finally {
      if (mounted) setState(() => uploading = false);
    }
  }

  Future<void> delete(Map<String, dynamic> doc) async {
    try {
      await widget.api.deleteDocument(doc['id'] as String);
      await refresh();
    } catch (e) {
      _show(e);
    }
  }

  void _show(Object e) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Documents'),
        actions: [IconButton(tooltip: 'Refresh', icon: const Icon(Icons.refresh), onPressed: refresh)],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: uploading ? null : pickAndUpload,
        icon: uploading
            ? const SizedBox.square(dimension: 20, child: CircularProgressIndicator(strokeWidth: 2))
            : const Icon(Icons.upload_file),
        label: Text(uploading ? 'Uploading…' : 'Upload'),
      ),
      body: docs.isEmpty
          ? const Center(child: Text('No documents yet. Upload text (.txt, .md, .pdf), images (.png, .jpg), audio (.mp3, .m4a, .wav) or video (.mp4, .mov) to get started.'))
          : ListView(
              padding: const EdgeInsets.only(bottom: 88), // room for the upload button
              children: [
                for (final d in docs)
                  ListTile(
                    leading: switch (d['status']) {
                      'ready' when d['modality'] == 'image' => ClipRRect(
                          borderRadius: BorderRadius.circular(6),
                          child: Image.network(fileUrl(d['storagePath'] as String),
                              width: 40, height: 40, fit: BoxFit.cover, semanticLabel: 'Thumbnail of ${d['filename']}'),
                        ),
                      'ready' when d['modality'] == 'audio' => Icon(Icons.graphic_eq, color: scheme.primary, semanticLabel: 'Audio, ready'),
                      'ready' when d['modality'] == 'video' => Icon(Icons.movie_outlined, color: scheme.primary, semanticLabel: 'Video, ready'),
                      'ready' => Icon(Icons.check_circle, color: scheme.primary, semanticLabel: 'Ready'),
                      'failed' => Icon(Icons.error, color: scheme.error, semanticLabel: 'Failed'),
                      _ => const SizedBox.square(
                          dimension: 24,
                          child: CircularProgressIndicator(strokeWidth: 2, semanticsLabel: 'Indexing'),
                        ),
                    },
                    title: Text(d['filename'] as String),
                    subtitle: Text(d['status'] == 'failed' ? 'Failed: ${d['error']}' : '${d['modality']} · ${d['status']}'),
                    trailing: IconButton(
                      tooltip: 'Delete ${d['filename']}',
                      icon: const Icon(Icons.delete_outline),
                      onPressed: () => delete(d),
                    ),
                  ),
              ],
            ),
    );
  }
}
