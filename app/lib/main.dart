import 'package:flutter/material.dart';

import 'api.dart';
import 'chat_page.dart';
import 'documents_page.dart';

void main() => runApp(const RagChatApp());

class RagChatApp extends StatelessWidget {
  const RagChatApp({super.key});

  @override
  Widget build(BuildContext context) => MaterialApp(
        title: 'RAG Chat',
        theme: ThemeData(colorSchemeSeed: Colors.teal),
        darkTheme: ThemeData(colorSchemeSeed: Colors.teal, brightness: Brightness.dark),
        home: const HomePage(),
      );
}

class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  final api = Api();
  int tab = 0;

  @override
  Widget build(BuildContext context) => Scaffold(
        body: Row(children: [
          NavigationRail(
            selectedIndex: tab,
            onDestinationSelected: (i) => setState(() => tab = i),
            labelType: NavigationRailLabelType.all,
            destinations: const [
              NavigationRailDestination(icon: Icon(Icons.chat_outlined), selectedIcon: Icon(Icons.chat), label: Text('Chat')),
              NavigationRailDestination(icon: Icon(Icons.folder_outlined), selectedIcon: Icon(Icons.folder), label: Text('Documents')),
            ],
          ),
          const VerticalDivider(width: 1),
          // IndexedStack keeps both pages alive, so a streaming answer survives switching tabs.
          Expanded(child: IndexedStack(index: tab, children: [ChatPage(api: api), DocumentsPage(api: api)])),
        ]),
      );
}
