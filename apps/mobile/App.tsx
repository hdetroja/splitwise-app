import { SafeAreaView, StatusBar, StyleSheet, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import Constants from "expo-constants";

const configuredUrl =
  process.env.EXPO_PUBLIC_WEB_URL ||
  (Constants.expoConfig?.extra?.webUrl as string | undefined) ||
  "";

export default function App() {
  if (!configuredUrl) {
    return (
      <SafeAreaView style={styles.centered}>
        <StatusBar barStyle="light-content" />
        <View style={styles.card}>
          <Text style={styles.title}>Mobile App Not Configured</Text>
          <Text style={styles.body}>
            Set EXPO_PUBLIC_WEB_URL or app.json -> expo.extra.webUrl to your deployed frontend URL.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" />
      <WebView source={{ uri: configuredUrl }} startInLoadingState />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#030a1d"
  },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#030a1d",
    padding: 24
  },
  card: {
    borderWidth: 1,
    borderColor: "#1f4b8f",
    borderRadius: 16,
    padding: 16,
    backgroundColor: "#07173d"
  },
  title: {
    color: "#e8f1ff",
    fontSize: 20,
    fontWeight: "700",
    marginBottom: 8
  },
  body: {
    color: "#b5c8ee",
    fontSize: 14,
    lineHeight: 20
  }
});
